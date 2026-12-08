// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPermit2} from "./interfaces/IPermit2.sol";

/// @title AeacusPact
/// @notice Accountable purchases for AI agents on Elysium. A pact is one purchase:
///
/// - **Escrow** (`open`): the buyer locks `cap` here. A verifier signs one verdict over a condition the
///   buyer froze before paying; the seller is paid what the verdict allows and the rest goes back to the
///   buyer. DENY, silence (when agreed) and missed deadlines return everything to the buyer.
/// - **Metered escrow** (`open` with a `meterKey`): no verdict; the seller closes the pact with the
///   buyer's latest signed usage voucher and is paid `units * unitPrice`, never more than `cap`.
/// - **Exact payment** (`pay`): the buyer pays the seller directly and the pact is recorded here, so a
///   refund (through `AeacusRefundVault`) can be checked against a real payment. Refunds are
///   seller-cooperative.
///
/// Every party except the buyer of a direct `open`/`pay` can be relayed: the buyer authorizes the
/// transfer with one Permit2 signature whose witness is the full pact terms, the seller can settle with
/// an EIP-712 signature, and verdicts and releases need no caller at all.
///
/// Invariants (tested in `test/AeacusPact.t.sol`):
/// 1. Exactly one terminal state per escrow pact: `Settled` or `Released`.
/// 2. At terminal, `paidToSeller + returnedToBuyer == cap`.
/// 3. The admin can never move funds or change an open pact; it can only rotate the verifier for pacts
///    opened afterwards.
/// 4. One verdict per pact. Metered pacts never take a verdict.
/// 5. `release` only ever pays the buyer.
contract AeacusPact is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------ types

    enum State {
        None,
        Funded,
        Allowed,
        Denied,
        Settled,
        Released,
        Paid
    }

    /// @notice What happens when no verdict arrives by `verdictDeadline`. Agreed at open.
    enum Silence {
        None,
        /// Anyone may `release` the escrow to the buyer.
        Refund,
        /// The seller may `settle` up to `cap`.
        Pay
    }

    enum Verdict {
        None,
        Allow,
        Deny
    }

    enum ReleaseReason {
        None,
        Denied,
        Silence,
        Deadline
    }

    /// @notice The terms of an escrow pact. The buyer's Permit2 signature commits to all of them.
    struct OpenParams {
        address buyer;
        address seller;
        uint256 cap;
        /// `uint64(bytes8(sha256(idempotencyKey)))`: retries reuse the same pact.
        uint64 nonce;
        /// sha256 of the canonical JSON condition, frozen before payment.
        bytes32 conditionHash;
        /// Metered pacts only: token units per unit of usage. Zero for verdict pacts.
        uint256 unitPrice;
        /// Metered pacts only: the buyer's per-pact key that signs usage vouchers. Zero for verdict pacts.
        address meterKey;
        Silence silence;
        /// Unix seconds. `now < verdictDeadline < settleDeadline <= now + maxPactDuration`.
        uint64 verdictDeadline;
        uint64 settleDeadline;
    }

    /// @notice The terms of an exact payment straight to the seller.
    struct PayParams {
        address buyer;
        address seller;
        uint256 amount;
        uint64 nonce;
        bytes32 conditionHash;
    }

    struct Pact {
        address buyer;
        State state;
        Silence silence;
        uint64 openedAt;
        address seller;
        uint64 verdictDeadline;
        /// Snapshot of the verifier at open; rotating the verifier never affects an open pact.
        address verifier;
        uint64 settleDeadline;
        address meterKey;
        uint256 cap;
        uint256 unitPrice;
        bytes32 conditionHash;
        bytes32 envelopeHash;
        /// From the ALLOW verdict, or `cap` under `Silence.Pay`, or the metered amount.
        uint256 allowedAmount;
        uint256 paidToSeller;
        uint256 returnedToBuyer;
    }

    /// @notice The compact, on-chain form of a signed Witness verdict-v1 envelope.
    struct VerdictAttestation {
        bytes32 pactId;
        bytes32 conditionHash;
        /// sha256 of the signed envelope's proof (the envelope reference).
        bytes32 envelopeHash;
        Verdict verdict;
        /// Owed to the seller: `0 < amount <= cap` for ALLOW (partial delivery), `0` for DENY.
        uint256 amount;
        /// Unix seconds; `openedAt <= issuedAt <= now`.
        uint64 issuedAt;
    }

    // ------------------------------------------------------------- constants

    bytes32 public constant OPEN_PARAMS_TYPEHASH = keccak256(
        "OpenParams(address buyer,address seller,uint256 cap,uint64 nonce,bytes32 conditionHash,uint256 unitPrice,address meterKey,uint8 silence,uint64 verdictDeadline,uint64 settleDeadline)"
    );
    bytes32 public constant PAY_PARAMS_TYPEHASH =
        keccak256("PayParams(address buyer,address seller,uint256 amount,uint64 nonce,bytes32 conditionHash)");
    bytes32 public constant VERDICT_TYPEHASH = keccak256(
        "VerdictAttestation(bytes32 pactId,bytes32 conditionHash,bytes32 envelopeHash,uint8 verdict,uint256 amount,uint64 issuedAt)"
    );
    /// @notice The least time a pact may leave the verifier: a payment signed long ago and opened late can
    /// not leave the verdict window (and, with `Silence.Pay`, the seller's payout) a few seconds away.
    uint64 public constant MIN_VERDICT_WINDOW = 15;
    bytes32 public constant USAGE_TYPEHASH = keccak256("UsageVoucher(bytes32 pactId,uint32 units)");
    bytes32 public constant SETTLE_TYPEHASH =
        keccak256("SettleAuthorization(bytes32 pactId,uint256 actual,uint64 deadline)");
    bytes32 public constant CLOSE_METER_TYPEHASH =
        keccak256("CloseMeterAuthorization(bytes32 pactId,uint32 units,uint64 deadline)");
    bytes32 public constant DELIVERY_TYPEHASH = keccak256("Delivery(bytes32 pactId,bytes32 bodySha256)");

    /// @dev Permit2 witness type strings: `<Type> witness)<Type>(...)TokenPermissions(address token,uint256 amount)`.
    string public constant OPEN_WITNESS_TYPE_STRING =
        "OpenParams witness)OpenParams(address buyer,address seller,uint256 cap,uint64 nonce,bytes32 conditionHash,uint256 unitPrice,address meterKey,uint8 silence,uint64 verdictDeadline,uint64 settleDeadline)TokenPermissions(address token,uint256 amount)";
    string public constant PAY_WITNESS_TYPE_STRING =
        "PayParams witness)PayParams(address buyer,address seller,uint256 amount,uint64 nonce,bytes32 conditionHash)TokenPermissions(address token,uint256 amount)";

    // ---------------------------------------------------------------- config

    /// @notice The only token pacts accept (USDC on Elysium).
    IERC20 public immutable token;
    IPermit2 public immutable permit2;
    /// @notice Upper bound on `settleDeadline - now` at open, in seconds.
    uint64 public immutable maxPactDuration;

    address public admin;
    address public pendingAdmin;
    /// @notice The verifier snapshotted into pacts opened from now on.
    address public verifier;

    mapping(bytes32 pactId => Pact) private _pacts;

    /// @notice Amounts a transfer could not deliver (for example, a frozen account), claimable later.
    mapping(address account => uint256) public owed;
    /// @notice Sum of `owed`; held by this contract.
    uint256 public totalOwed;

    // ---------------------------------------------------------------- events

    event Opened(
        bytes32 indexed pactId,
        address indexed buyer,
        address indexed seller,
        uint256 cap,
        bytes32 conditionHash,
        bool metered,
        Silence silence,
        uint64 verdictDeadline,
        uint64 settleDeadline
    );
    event Paid(bytes32 indexed pactId, address indexed buyer, address indexed seller, uint256 amount, bytes32 conditionHash);
    event VerdictRecorded(bytes32 indexed pactId, Verdict verdict, uint256 amount, bytes32 envelopeHash);
    event Settled(bytes32 indexed pactId, uint256 toSeller, uint256 toBuyer);
    event MeterClosed(bytes32 indexed pactId, uint32 units, uint256 toSeller, uint256 toBuyer);
    event Released(bytes32 indexed pactId, ReleaseReason reason, uint256 toBuyer);
    event PaymentDeferred(bytes32 indexed pactId, address indexed account, uint256 amount);
    event Claimed(address indexed account, address indexed to, uint256 amount);
    event VerifierSet(address indexed verifier);
    event AdminTransferStarted(address indexed currentAdmin, address indexed pendingAdmin);
    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);

    // ---------------------------------------------------------------- errors

    error AlreadyExists();
    error PactNotFound();
    error InvalidState();
    error InvalidAmount();
    error InvalidAddress();
    error SelfDealing();
    error BadDeadlines();
    error VerdictWindowClosed();
    error SettleWindowClosed();
    error NotReleasable();
    error AttestationMismatch();
    error BadSignature();
    error NotMetered();
    error IsMetered();
    error Unauthorized();
    error SignatureExpired();
    error BadMeterTerms();
    error TransferShortfall();
    error NothingOwed();

    // ----------------------------------------------------------- constructor

    constructor(address admin_, IERC20 token_, IPermit2 permit2_, address verifier_, uint64 maxPactDuration_)
        EIP712("Aeacus", "1")
    {
        if (admin_ == address(0) || address(token_) == address(0) || address(permit2_) == address(0)) {
            revert InvalidAddress();
        }
        if (verifier_ == address(0)) revert InvalidAddress();
        if (maxPactDuration_ == 0) revert BadDeadlines();
        admin = admin_;
        token = token_;
        permit2 = permit2_;
        verifier = verifier_;
        maxPactDuration = maxPactDuration_;
        emit AdminTransferred(address(0), admin_);
        emit VerifierSet(verifier_);
    }

    // ----------------------------------------------------------------- admin

    /// @notice Rotates the verifier for pacts opened afterwards. Open pacts keep their snapshot.
    function setVerifier(address newVerifier) external {
        if (msg.sender != admin) revert Unauthorized();
        if (newVerifier == address(0)) revert InvalidAddress();
        verifier = newVerifier;
        emit VerifierSet(newVerifier);
    }

    function transferAdmin(address newAdmin) external {
        if (msg.sender != admin) revert Unauthorized();
        pendingAdmin = newAdmin;
        emit AdminTransferStarted(admin, newAdmin);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin || msg.sender == address(0)) revert Unauthorized();
        emit AdminTransferred(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
    }

    // ------------------------------------------------------------------ open

    /// @notice Opens an escrow pact, pulling `cap` from the buyer (who must be the caller and must have
    /// approved this contract). Returns the pact id.
    function open(OpenParams calldata p) external nonReentrant returns (bytes32 pactId) {
        if (msg.sender != p.buyer) revert Unauthorized();
        pactId = _checkOpen(p);
        _pullExact(p.buyer, p.cap);
        _storeOpen(pactId, p);
    }

    /// @notice Opens an escrow pact for the buyer from a Permit2 signature whose witness is `p`. Anyone may
    /// submit it (an x402 facilitator does), but nothing about the terms can be changed.
    function openWithPermit2(OpenParams calldata p, uint256 permitNonce, uint256 permitDeadline, bytes calldata signature)
        external
        nonReentrant
        returns (bytes32 pactId)
    {
        pactId = _checkOpen(p);
        uint256 before = token.balanceOf(address(this));
        permit2.permitWitnessTransferFrom(
            IPermit2.PermitTransferFrom({
                permitted: IPermit2.TokenPermissions({token: address(token), amount: p.cap}),
                nonce: permitNonce,
                deadline: permitDeadline
            }),
            IPermit2.SignatureTransferDetails({to: address(this), requestedAmount: p.cap}),
            p.buyer,
            hashOpenParams(p),
            OPEN_WITNESS_TYPE_STRING,
            signature
        );
        if (token.balanceOf(address(this)) - before != p.cap) revert TransferShortfall();
        _storeOpen(pactId, p);
    }

    function _checkOpen(OpenParams calldata p) private view returns (bytes32 pactId) {
        if (p.buyer == address(0) || p.seller == address(0) || p.seller == address(this)) revert InvalidAddress();
        if (p.buyer == p.seller) revert SelfDealing();
        if (p.cap == 0) revert InvalidAmount();
        if (p.silence != Silence.Refund && p.silence != Silence.Pay) revert BadMeterTerms();
        bool metered = p.meterKey != address(0);
        if (metered ? p.unitPrice == 0 : p.unitPrice != 0) revert BadMeterTerms();
        uint256 nowTs = block.timestamp;
        if (
            p.verdictDeadline < nowTs + MIN_VERDICT_WINDOW || p.verdictDeadline >= p.settleDeadline
                || p.settleDeadline > nowTs + maxPactDuration
        ) revert BadDeadlines();
        pactId = pactIdFor(p.buyer, p.seller, p.nonce, p.conditionHash);
        if (_pacts[pactId].state != State.None) revert AlreadyExists();
    }

    function _storeOpen(bytes32 pactId, OpenParams calldata p) private {
        Pact storage s = _pacts[pactId];
        s.buyer = p.buyer;
        s.state = State.Funded;
        s.silence = p.silence;
        s.openedAt = uint64(block.timestamp);
        s.seller = p.seller;
        s.verdictDeadline = p.verdictDeadline;
        s.verifier = verifier;
        s.settleDeadline = p.settleDeadline;
        s.meterKey = p.meterKey;
        s.cap = p.cap;
        s.unitPrice = p.unitPrice;
        s.conditionHash = p.conditionHash;
        emit Opened(
            pactId,
            p.buyer,
            p.seller,
            p.cap,
            p.conditionHash,
            p.meterKey != address(0),
            p.silence,
            p.verdictDeadline,
            p.settleDeadline
        );
    }

    // ------------------------------------------------------------------- pay

    /// @notice Pays the seller directly (exact mode) and records the pact. The buyer is the caller.
    function pay(PayParams calldata p) external nonReentrant returns (bytes32 pactId) {
        if (msg.sender != p.buyer) revert Unauthorized();
        pactId = _checkPay(p);
        _storePay(pactId, p);
        uint256 before = token.balanceOf(p.seller);
        token.safeTransferFrom(p.buyer, p.seller, p.amount);
        if (token.balanceOf(p.seller) - before != p.amount) revert TransferShortfall();
    }

    /// @notice Pays the seller directly from a Permit2 signature whose witness is `p`. Relayable.
    function payWithPermit2(PayParams calldata p, uint256 permitNonce, uint256 permitDeadline, bytes calldata signature)
        external
        nonReentrant
        returns (bytes32 pactId)
    {
        pactId = _checkPay(p);
        _storePay(pactId, p);
        uint256 before = token.balanceOf(p.seller);
        permit2.permitWitnessTransferFrom(
            IPermit2.PermitTransferFrom({
                permitted: IPermit2.TokenPermissions({token: address(token), amount: p.amount}),
                nonce: permitNonce,
                deadline: permitDeadline
            }),
            IPermit2.SignatureTransferDetails({to: p.seller, requestedAmount: p.amount}),
            p.buyer,
            hashPayParams(p),
            PAY_WITNESS_TYPE_STRING,
            signature
        );
        if (token.balanceOf(p.seller) - before != p.amount) revert TransferShortfall();
    }

    function _checkPay(PayParams calldata p) private view returns (bytes32 pactId) {
        if (p.buyer == address(0) || p.seller == address(0) || p.seller == address(this)) revert InvalidAddress();
        if (p.buyer == p.seller) revert SelfDealing();
        if (p.amount == 0) revert InvalidAmount();
        pactId = pactIdFor(p.buyer, p.seller, p.nonce, p.conditionHash);
        if (_pacts[pactId].state != State.None) revert AlreadyExists();
    }

    function _storePay(bytes32 pactId, PayParams calldata p) private {
        Pact storage s = _pacts[pactId];
        s.buyer = p.buyer;
        s.state = State.Paid;
        s.openedAt = uint64(block.timestamp);
        s.seller = p.seller;
        s.cap = p.amount;
        s.conditionHash = p.conditionHash;
        s.allowedAmount = p.amount;
        s.paidToSeller = p.amount;
        emit Paid(pactId, p.buyer, p.seller, p.amount, p.conditionHash);
    }

    // --------------------------------------------------------------- verdict

    /// @notice Records the single verdict of a verdict pact. No caller check: the verifier's signature is
    /// the authority.
    function recordVerdict(bytes32 pactId, VerdictAttestation calldata a, bytes calldata signature) external {
        Pact storage s = _existing(pactId);
        if (s.state != State.Funded) revert InvalidState();
        if (s.meterKey != address(0)) revert IsMetered();
        if (block.timestamp > s.verdictDeadline) revert VerdictWindowClosed();
        if (
            a.pactId != pactId || a.conditionHash != s.conditionHash || a.issuedAt < s.openedAt
                || a.issuedAt > block.timestamp
        ) revert AttestationMismatch();
        if (a.verdict == Verdict.Allow) {
            if (a.amount == 0 || a.amount > s.cap) revert InvalidAmount();
        } else if (a.verdict == Verdict.Deny) {
            if (a.amount != 0) revert InvalidAmount();
        } else {
            revert AttestationMismatch();
        }
        if (!SignatureChecker.isValidSignatureNow(s.verifier, verdictDigest(a), signature)) revert BadSignature();

        if (a.verdict == Verdict.Allow) {
            s.state = State.Allowed;
            s.allowedAmount = a.amount;
        } else {
            s.state = State.Denied;
        }
        s.envelopeHash = a.envelopeHash;
        emit VerdictRecorded(pactId, a.verdict, a.amount, a.envelopeHash);
    }

    // ---------------------------------------------------------------- settle

    /// @notice Pays `actual` to the seller and returns the rest to the buyer. Seller only.
    function settle(bytes32 pactId, uint256 actual) external nonReentrant {
        Pact storage s = _existing(pactId);
        if (msg.sender != s.seller) revert Unauthorized();
        _settle(pactId, s, actual);
    }

    /// @notice `settle` authorized by the seller's EIP-712 signature, so anyone can relay it.
    function settleBySig(bytes32 pactId, uint256 actual, uint64 deadline, bytes calldata sellerSignature)
        external
        nonReentrant
    {
        Pact storage s = _existing(pactId);
        if (block.timestamp > deadline) revert SignatureExpired();
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(SETTLE_TYPEHASH, pactId, actual, deadline)));
        if (!SignatureChecker.isValidSignatureNow(s.seller, digest, sellerSignature)) revert BadSignature();
        _settle(pactId, s, actual);
    }

    function _settle(bytes32 pactId, Pact storage s, uint256 actual) private {
        if (s.meterKey != address(0)) revert IsMetered();
        if (s.state != State.Allowed && s.state != State.Funded) revert InvalidState();
        if (block.timestamp > s.settleDeadline) revert SettleWindowClosed();
        if (s.state == State.Allowed) {
            // allowedAmount comes from the verdict
        } else if (s.state == State.Funded && s.silence == Silence.Pay && block.timestamp > s.verdictDeadline) {
            s.allowedAmount = s.cap;
        } else {
            revert InvalidState();
        }
        if (actual == 0 || actual > s.allowedAmount) revert InvalidAmount();

        uint256 toBuyer = s.cap - actual;
        s.state = State.Settled;
        s.paidToSeller = actual;
        s.returnedToBuyer = toBuyer;
        emit Settled(pactId, actual, toBuyer);
        _payOut(pactId, s.seller, actual);
        _payOut(pactId, s.buyer, toBuyer);
    }

    // ----------------------------------------------------------------- meter

    /// @notice Settles a metered pact from the buyer's latest signed usage voucher. Seller only.
    function closeMeter(bytes32 pactId, uint32 units, bytes calldata voucherSignature) external nonReentrant {
        Pact storage s = _existing(pactId);
        if (msg.sender != s.seller) revert Unauthorized();
        _closeMeter(pactId, s, units, voucherSignature);
    }

    /// @notice `closeMeter` authorized by the seller's EIP-712 signature, so anyone can relay it.
    function closeMeterBySig(
        bytes32 pactId,
        uint32 units,
        bytes calldata voucherSignature,
        uint64 deadline,
        bytes calldata sellerSignature
    ) external nonReentrant {
        Pact storage s = _existing(pactId);
        if (block.timestamp > deadline) revert SignatureExpired();
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(CLOSE_METER_TYPEHASH, pactId, units, deadline)));
        if (!SignatureChecker.isValidSignatureNow(s.seller, digest, sellerSignature)) revert BadSignature();
        _closeMeter(pactId, s, units, voucherSignature);
    }

    function _closeMeter(bytes32 pactId, Pact storage s, uint32 units, bytes calldata voucherSignature) private {
        if (s.meterKey == address(0)) revert NotMetered();
        if (s.state != State.Funded) revert InvalidState();
        if (block.timestamp > s.settleDeadline) revert SettleWindowClosed();
        uint256 actual = uint256(units) * s.unitPrice;
        if (actual > s.cap) revert InvalidAmount();
        if (!SignatureChecker.isValidSignatureNow(s.meterKey, usageDigest(pactId, units), voucherSignature)) {
            revert BadSignature();
        }

        uint256 toBuyer = s.cap - actual;
        s.state = State.Settled;
        s.allowedAmount = actual;
        s.paidToSeller = actual;
        s.returnedToBuyer = toBuyer;
        emit MeterClosed(pactId, units, actual, toBuyer);
        _payOut(pactId, s.seller, actual);
        _payOut(pactId, s.buyer, toBuyer);
    }

    // --------------------------------------------------------------- release

    /// @notice Returns the whole escrow to the buyer when the rules allow it. Anyone may call it.
    /// Allowed when: Denied; or (Funded or Allowed) and past `settleDeadline`; or Funded, not metered,
    /// silence Refund and past `verdictDeadline`.
    function release(bytes32 pactId) external nonReentrant {
        Pact storage s = _existing(pactId);
        State state = s.state;
        if (state == State.Settled || state == State.Released || state == State.Paid) revert InvalidState();

        ReleaseReason reason;
        if (state == State.Denied) {
            reason = ReleaseReason.Denied;
        } else if (block.timestamp > s.settleDeadline) {
            reason = ReleaseReason.Deadline;
        } else if (
            state == State.Funded && s.meterKey == address(0) && s.silence == Silence.Refund
                && block.timestamp > s.verdictDeadline
        ) {
            reason = ReleaseReason.Silence;
        } else {
            revert NotReleasable();
        }

        uint256 cap = s.cap;
        s.state = State.Released;
        s.returnedToBuyer = cap;
        emit Released(pactId, reason, cap);
        _payOut(pactId, s.buyer, cap);
    }

    // ----------------------------------------------------------------- claim

    /// @notice Withdraws what a failed transfer left owed to the caller (for example, after their account
    /// was frozen and then unfrozen). It pays only the caller itself: paying another address would let a
    /// blocklisted account move its funds around the token's blocklist.
    function claim() external nonReentrant {
        uint256 amount = owed[msg.sender];
        if (amount == 0) revert NothingOwed();
        owed[msg.sender] = 0;
        totalOwed -= amount;
        emit Claimed(msg.sender, msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    // ----------------------------------------------------------------- views

    function getPact(bytes32 pactId) external view returns (Pact memory) {
        Pact memory p = _pacts[pactId];
        if (p.state == State.None) revert PactNotFound();
        return p;
    }

    /// @notice `keccak256(abi.encode(chainId, this, buyer, seller, nonce, conditionHash))`: bound to one
    /// deployment on one chain, so nothing signed for a pact can be replayed elsewhere.
    function pactIdFor(address buyer, address seller, uint64 nonce, bytes32 conditionHash)
        public
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(block.chainid, address(this), buyer, seller, nonce, conditionHash));
    }

    function hashOpenParams(OpenParams calldata p) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                OPEN_PARAMS_TYPEHASH,
                p.buyer,
                p.seller,
                p.cap,
                p.nonce,
                p.conditionHash,
                p.unitPrice,
                p.meterKey,
                uint8(p.silence),
                p.verdictDeadline,
                p.settleDeadline
            )
        );
    }

    function hashPayParams(PayParams calldata p) public pure returns (bytes32) {
        return keccak256(abi.encode(PAY_PARAMS_TYPEHASH, p.buyer, p.seller, p.amount, p.nonce, p.conditionHash));
    }

    /// @notice The EIP-712 digest the verifier signs.
    function verdictDigest(VerdictAttestation calldata a) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    VERDICT_TYPEHASH, a.pactId, a.conditionHash, a.envelopeHash, uint8(a.verdict), a.amount, a.issuedAt
                )
            )
        );
    }

    /// @notice The EIP-712 digest the buyer's meter key signs.
    function usageDigest(bytes32 pactId, uint32 units) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(USAGE_TYPEHASH, pactId, units)));
    }

    /// @notice The EIP-712 digest a seller's delivery key signs over a delivered body (checked off-chain).
    function deliveryDigest(bytes32 pactId, bytes32 bodySha256) external view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(DELIVERY_TYPEHASH, pactId, bodySha256)));
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // -------------------------------------------------------------- internal

    function _existing(bytes32 pactId) private view returns (Pact storage s) {
        s = _pacts[pactId];
        if (s.state == State.None) revert PactNotFound();
    }

    function _pullExact(address from, uint256 amount) private {
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(from, address(this), amount);
        if (token.balanceOf(address(this)) - before != amount) revert TransferShortfall();
    }

    /// @dev Pays `to` from escrow. If the token refuses (a frozen account), the amount is credited to `to`
    /// instead, so one party's frozen account can never block the other party's payout.
    function _payOut(bytes32 pactId, address to, uint256 amount) private {
        if (amount == 0) return;
        if (!token.trySafeTransfer(to, amount)) {
            owed[to] += amount;
            totalOwed += amount;
            emit PaymentDeferred(pactId, to, amount);
        }
    }
}
