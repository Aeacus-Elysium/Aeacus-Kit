// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {AeacusPact} from "../src/AeacusPact.sol";
import {AeacusRefundVault} from "../src/AeacusRefundVault.sol";
import {AeacusReceiptAnchor} from "../src/AeacusReceiptAnchor.sol";
import {AeacusSellerRegistry} from "../src/AeacusSellerRegistry.sol";
import {Base} from "./Base.t.sol";

contract RefundVaultTest is Base {
    address internal refunder = address(0x4EF);

    function setUp() public override {
        super.setUp();
        vm.startPrank(seller);
        usdc.approve(address(vault), type(uint256).max);
        vault.deposit(seller, 100e6);
        vault.setRefundPolicy(refunder, 7 days);
        vm.stopPrank();
    }

    function payOnce(uint64 nonce, uint256 amount) internal returns (bytes32 id) {
        vm.prank(buyer);
        id = pact.pay(AeacusPact.PayParams({buyer: buyer, seller: seller, amount: amount, nonce: nonce, conditionHash: COND}));
    }

    function test_refund_goesToTheBuyer() public {
        bytes32 id = payOnce(1, 4e6);
        uint256 before = usdc.balanceOf(buyer);
        vm.prank(refunder);
        vault.refund(seller, id, 1e6);
        vm.prank(seller);
        vault.refund(seller, id, 3e6);
        assertEq(usdc.balanceOf(buyer) - before, 4e6);
        assertEq(vault.refunded(id), 4e6);
        (uint256 balance,,) = vault.merchants(seller);
        assertEq(balance, 96e6);
    }

    function test_refund_neverExceedsThePayment() public {
        bytes32 id = payOnce(1, 4e6);
        vm.prank(seller);
        vault.refund(seller, id, 3e6);
        vm.prank(seller);
        vm.expectRevert(AeacusRefundVault.ExceedsPayment.selector);
        vault.refund(seller, id, 1e6 + 1);
    }

    function test_refund_onlyMerchantOrItsRefunder() public {
        bytes32 id = payOnce(1, 4e6);
        vm.prank(buyer);
        vm.expectRevert(AeacusRefundVault.Unauthorized.selector);
        vault.refund(seller, id, 1e6);
        vm.prank(address(0));
        vm.expectRevert(AeacusRefundVault.Unauthorized.selector);
        vault.refund(address(0xDEAD), id, 1e6);
    }

    function test_refund_onlyForThisMerchantsExactPayments() public {
        // An escrow pact is not an exact payment.
        bytes32 escrowId = openDirect(params(1e6, AeacusPact.Silence.Refund));
        vm.prank(seller);
        vm.expectRevert(AeacusRefundVault.NotAnExactPayment.selector);
        vault.refund(seller, escrowId, 1e6);

        // Another merchant's float cannot refund this seller's payment.
        address other = address(0x07E2);
        usdc.mint(other, 10e6);
        vm.startPrank(other);
        usdc.approve(address(vault), type(uint256).max);
        vault.deposit(other, 10e6);
        vault.setRefundPolicy(address(0), 7 days);
        vm.stopPrank();
        bytes32 id = payOnce(2, 4e6);
        vm.prank(other);
        vm.expectRevert(AeacusRefundVault.NotAnExactPayment.selector);
        vault.refund(other, id, 1e6);

        vm.prank(seller);
        vm.expectRevert(AeacusPact.PactNotFound.selector);
        vault.refund(seller, bytes32(uint256(42)), 1e6);
    }

    function test_refund_window() public {
        bytes32 id = payOnce(1, 4e6);
        vm.warp(block.timestamp + 7 days + 1);
        vm.prank(seller);
        vm.expectRevert(AeacusRefundVault.RefundWindowClosed.selector);
        vault.refund(seller, id, 1e6);
    }

    function test_refund_needsFloat() public {
        bytes32 id = payOnce(1, 4e6);
        vm.prank(seller);
        vault.withdraw(99e6, seller);
        vm.prank(seller);
        vm.expectRevert(AeacusRefundVault.InsufficientFloat.selector);
        vault.refund(seller, id, 2e6);
    }

    function test_withdraw_onlyOwnFloat() public {
        vm.prank(buyer);
        vm.expectRevert(AeacusRefundVault.InvalidAmount.selector);
        vault.withdraw(1e6, buyer);
    }
}

contract ReceiptAnchorTest is Base {
    AeacusReceiptAnchor internal anchorC;
    address internal anchorer = address(0xA4C);

    function setUp() public override {
        super.setUp();
        anchorC = new AeacusReceiptAnchor(admin);
        vm.prank(admin);
        anchorC.setAnchorer(anchorer, true);
    }

    function node(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a <= b ? sha256(abi.encodePacked(a, b)) : sha256(abi.encodePacked(b, a));
    }

    function test_anchorAndVerify() public {
        bytes32 l0 = anchorC.receiptLeaf(bytes32(uint256(1)), 2, 7.5e6, 2.5e6, keccak256("env"), 1_800_000_000);
        bytes32 l1 = anchorC.receiptLeaf(bytes32(uint256(2)), 3, 0, 1e6, bytes32(0), 1_800_000_100);
        bytes32 l2 = anchorC.receiptLeaf(bytes32(uint256(3)), 1, 1e6, 0, bytes32(0), 1_800_000_200);
        // Three leaves: (l0,l1) pair up, l2 is promoted.
        bytes32 n01 = node(l0, l1);
        bytes32 root = node(n01, l2);

        vm.prank(relayer);
        vm.expectRevert(AeacusReceiptAnchor.Unauthorized.selector);
        anchorC.anchor(root, 3);

        vm.prank(anchorer);
        uint256 batchId = anchorC.anchor(root, 3);
        assertEq(batchId, 0);

        bytes32[] memory proof0 = new bytes32[](2);
        proof0[0] = l1;
        proof0[1] = l2;
        assertTrue(anchorC.verifyReceipt(0, l0, proof0));

        bytes32[] memory proof2 = new bytes32[](1);
        proof2[0] = n01;
        assertTrue(anchorC.verifyReceipt(0, l2, proof2));

        proof2[0] = l0;
        assertFalse(anchorC.verifyReceipt(0, l2, proof2));
        assertFalse(anchorC.verifyReceipt(1, l2, proof2));
    }

    function test_anchor_rejectsEmptyOrHugeBatches() public {
        vm.startPrank(anchorer);
        vm.expectRevert(AeacusReceiptAnchor.InvalidBatch.selector);
        anchorC.anchor(bytes32(0), 1);
        vm.expectRevert(AeacusReceiptAnchor.InvalidBatch.selector);
        anchorC.anchor(bytes32(uint256(1)), 0);
        vm.expectRevert(AeacusReceiptAnchor.InvalidBatch.selector);
        anchorC.anchor(bytes32(uint256(1)), 4097);
        vm.stopPrank();
    }
}

contract SellerRegistryTest is Base {
    function test_sellerPublishesItsOwnEntries() public {
        AeacusSellerRegistry registry = new AeacusSellerRegistry();
        vm.startPrank(seller);
        registry.setDeliveryKey(address(0xD1));
        registry.setChallengeUrl("https://seller.example/aeacus/challenge");
        vm.stopPrank();
        assertEq(registry.deliveryKeyOf(seller), address(0xD1));
        assertEq(registry.challengeUrlOf(seller), "https://seller.example/aeacus/challenge");
        assertEq(registry.deliveryKeyOf(buyer), address(0));

        bytes memory long = new bytes(513);
        vm.prank(seller);
        vm.expectRevert(AeacusSellerRegistry.UrlTooLong.selector);
        registry.setChallengeUrl(string(long));
    }
}
