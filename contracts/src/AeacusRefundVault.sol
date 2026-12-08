// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AeacusPact} from "./AeacusPact.sol";

/// @title AeacusRefundVault
/// @notice Refund floats for exact-mode sellers. A seller (merchant) deposits a float; refunds for its
/// exact payments come out of it, to the buyer that paid, never to anyone else.
///
/// Refunds are seller-cooperative: only the merchant, or a refund-only key it names, can send one. What
/// the vault guarantees is the shape of a refund: it must name a real exact payment recorded by the pact
/// contract, made to this merchant, inside the merchant's refund window, it always goes to that
/// payment's buyer, and the refunds for one payment never add up to more than was paid.
contract AeacusRefundVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    AeacusPact public immutable pact;
    IERC20 public immutable token;

    struct Merchant {
        uint256 balance;
        /// A key that may only call `refund` for this merchant (for example, one held by a KMS).
        address refunder;
        /// Seconds after the payment during which a refund may be sent.
        uint64 refundWindow;
    }

    mapping(address merchant => Merchant) public merchants;
    mapping(bytes32 pactId => uint256) public refunded;

    event Deposited(address indexed merchant, address indexed from, uint256 amount);
    event Withdrawn(address indexed merchant, address indexed to, uint256 amount);
    event RefundPolicySet(address indexed merchant, address refunder, uint64 refundWindow);
    event Refunded(bytes32 indexed pactId, address indexed merchant, address indexed buyer, uint256 amount);

    error Unauthorized();
    error InvalidAmount();
    error InvalidAddress();
    error NotAnExactPayment();
    error RefundWindowClosed();
    error ExceedsPayment();
    error InsufficientFloat();

    constructor(AeacusPact pact_) {
        if (address(pact_) == address(0)) revert InvalidAddress();
        pact = pact_;
        token = pact_.token();
    }

    /// @notice Adds `amount` to `merchant`'s float, from the caller.
    function deposit(address merchant, uint256 amount) external nonReentrant {
        if (merchant == address(0)) revert InvalidAddress();
        if (amount == 0) revert InvalidAmount();
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = token.balanceOf(address(this)) - before;
        merchants[merchant].balance += received;
        emit Deposited(merchant, msg.sender, received);
    }

    /// @notice Withdraws from the caller's own float.
    function withdraw(uint256 amount, address to) external nonReentrant {
        if (to == address(0)) revert InvalidAddress();
        Merchant storage m = merchants[msg.sender];
        if (amount == 0 || amount > m.balance) revert InvalidAmount();
        m.balance -= amount;
        emit Withdrawn(msg.sender, to, amount);
        token.safeTransfer(to, amount);
    }

    /// @notice Sets the caller's refund-only key and refund window.
    function setRefundPolicy(address refunder, uint64 refundWindow) external {
        Merchant storage m = merchants[msg.sender];
        m.refunder = refunder;
        m.refundWindow = refundWindow;
        emit RefundPolicySet(msg.sender, refunder, refundWindow);
    }

    /// @notice Refunds `amount` of an exact payment to its buyer from `merchant`'s float. The caller must be
    /// the merchant or its refund-only key.
    function refund(address merchant, bytes32 pactId, uint256 amount) external nonReentrant {
        Merchant storage m = merchants[merchant];
        if (msg.sender != merchant && (msg.sender != m.refunder || m.refunder == address(0))) revert Unauthorized();
        if (amount == 0) revert InvalidAmount();

        AeacusPact.Pact memory p = pact.getPact(pactId);
        if (p.state != AeacusPact.State.Paid || p.seller != merchant) revert NotAnExactPayment();
        if (block.timestamp > uint256(p.openedAt) + m.refundWindow) revert RefundWindowClosed();
        uint256 total = refunded[pactId] + amount;
        if (total > p.paidToSeller) revert ExceedsPayment();
        if (amount > m.balance) revert InsufficientFloat();

        refunded[pactId] = total;
        m.balance -= amount;
        emit Refunded(pactId, merchant, p.buyer, amount);
        token.safeTransfer(p.buyer, amount);
    }
}
