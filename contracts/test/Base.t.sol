// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AeacusPact} from "../src/AeacusPact.sol";
import {AeacusRefundVault} from "../src/AeacusRefundVault.sol";
import {IPermit2} from "../src/interfaces/IPermit2.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";

/// Shared fixture: the real Permit2 bytecode (as deployed on Elysium) at its canonical address, a 6-decimal
/// USDC stand-in, the pact contract and a refund vault.
abstract contract Base is Test {
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    bytes32 internal constant TOKEN_PERMISSIONS_TYPEHASH = keccak256("TokenPermissions(address token,uint256 amount)");
    uint64 internal constant MAX_DURATION = 30 days;

    MockUSDC internal usdc;
    AeacusPact internal pact;
    AeacusRefundVault internal vault;

    uint256 internal buyerPk = 0xB0B;
    uint256 internal sellerPk = 0x5E11;
    uint256 internal verifierPk = 0x7E81F1E5;
    uint256 internal meterPk = 0x3E7E5;
    address internal buyer;
    address internal seller;
    address internal verifierAddr;
    address internal meterKey;
    address internal admin = address(0xAD);
    address internal relayer = address(0xFAC);

    bytes32 internal constant COND = keccak256("condition");

    function setUp() public virtual {
        vm.chainId(99901);
        vm.warp(1_800_000_000);
        bytes memory code = vm.parseBytes(vm.trim(vm.readFile("./fixtures/permit2.runtime.hex")));
        vm.etch(PERMIT2, code);

        buyer = vm.addr(buyerPk);
        seller = vm.addr(sellerPk);
        verifierAddr = vm.addr(verifierPk);
        meterKey = vm.addr(meterPk);

        usdc = new MockUSDC();
        pact = new AeacusPact(admin, IERC20(address(usdc)), IPermit2(PERMIT2), verifierAddr, MAX_DURATION);
        vault = new AeacusRefundVault(pact);

        usdc.mint(buyer, 1_000e6);
        usdc.mint(seller, 1_000e6);
        vm.prank(buyer);
        usdc.approve(address(pact), type(uint256).max);
        vm.prank(buyer);
        usdc.approve(PERMIT2, type(uint256).max);
    }

    // ---------------------------------------------------------------- params

    function params(uint256 cap, AeacusPact.Silence silence) internal view returns (AeacusPact.OpenParams memory p) {
        p = AeacusPact.OpenParams({
            buyer: buyer,
            seller: seller,
            cap: cap,
            nonce: 1,
            conditionHash: COND,
            unitPrice: 0,
            meterKey: address(0),
            silence: silence,
            verdictDeadline: uint64(block.timestamp + 10 minutes),
            settleDeadline: uint64(block.timestamp + 1 hours)
        });
    }

    function meteredParams(uint256 cap, uint256 unitPrice) internal view returns (AeacusPact.OpenParams memory p) {
        p = params(cap, AeacusPact.Silence.Refund);
        p.unitPrice = unitPrice;
        p.meterKey = meterKey;
    }

    function openDirect(AeacusPact.OpenParams memory p) internal returns (bytes32 id) {
        vm.prank(p.buyer);
        id = pact.open(p);
    }

    // ------------------------------------------------------------ signatures

    function sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function permit2Digest(
        uint256 amount,
        address spender,
        uint256 nonce,
        uint256 deadline,
        bytes32 witness,
        string memory witnessTypeString
    ) internal view returns (bytes32) {
        bytes32 typeHash = keccak256(
            abi.encodePacked(
                "PermitWitnessTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline,",
                witnessTypeString
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                typeHash,
                keccak256(abi.encode(TOKEN_PERMISSIONS_TYPEHASH, address(usdc), amount)),
                spender,
                nonce,
                deadline,
                witness
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", IPermit2(PERMIT2).DOMAIN_SEPARATOR(), structHash));
    }

    function openPermitSig(AeacusPact.OpenParams memory p, uint256 nonce, uint256 deadline, uint256 pk)
        internal
        view
        returns (bytes memory)
    {
        return sign(
            pk,
            permit2Digest(p.cap, address(pact), nonce, deadline, pact.hashOpenParams(p), pact.OPEN_WITNESS_TYPE_STRING())
        );
    }

    function payPermitSig(AeacusPact.PayParams memory p, uint256 nonce, uint256 deadline, uint256 pk)
        internal
        view
        returns (bytes memory)
    {
        return sign(
            pk,
            permit2Digest(p.amount, address(pact), nonce, deadline, pact.hashPayParams(p), pact.PAY_WITNESS_TYPE_STRING())
        );
    }

    function attestation(bytes32 id, AeacusPact.Verdict verdict, uint256 amount)
        internal
        view
        returns (AeacusPact.VerdictAttestation memory a)
    {
        a = AeacusPact.VerdictAttestation({
            pactId: id,
            conditionHash: COND,
            envelopeHash: keccak256("envelope"),
            verdict: verdict,
            amount: amount,
            issuedAt: uint64(block.timestamp)
        });
    }

    function recordAs(uint256 pk, bytes32 id, AeacusPact.VerdictAttestation memory a) internal {
        pact.recordVerdict(id, a, sign(pk, pact.verdictDigest(a)));
    }

    /// Signs first: `expectRevert` applies to the next call, and computing the digest is a call.
    function expectVerdictRevert(bytes4 selector, uint256 pk, bytes32 id, AeacusPact.VerdictAttestation memory a) internal {
        bytes memory sig = sign(pk, pact.verdictDigest(a));
        vm.expectRevert(selector);
        pact.recordVerdict(id, a, sig);
    }

    function settleSig(bytes32 id, uint256 actual, uint64 deadline, uint256 pk) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(abi.encode(pact.SETTLE_TYPEHASH(), id, actual, deadline));
        return sign(pk, keccak256(abi.encodePacked("\x19\x01", pact.domainSeparator(), structHash)));
    }

    function closeMeterSig(bytes32 id, uint32 units, uint64 deadline, uint256 pk) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(abi.encode(pact.CLOSE_METER_TYPEHASH(), id, units, deadline));
        return sign(pk, keccak256(abi.encodePacked("\x19\x01", pact.domainSeparator(), structHash)));
    }

    function assertConserved(bytes32 id) internal view {
        AeacusPact.Pact memory p = pact.getPact(id);
        assertEq(p.paidToSeller + p.returnedToBuyer, p.cap, "paid + returned == cap");
    }
}
