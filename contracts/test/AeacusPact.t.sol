// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AeacusPact} from "../src/AeacusPact.sol";
import {IPermit2} from "../src/interfaces/IPermit2.sol";
import {Base} from "./Base.t.sol";

contract AeacusPactTest is Base {
    // ----------------------------------------------------------- constructor

    function test_constructor_rejectsZeroValues() public {
        vm.expectRevert(AeacusPact.InvalidAddress.selector);
        new AeacusPact(address(0), IERC20(address(usdc)), IPermit2(PERMIT2), verifierAddr, MAX_DURATION);
        vm.expectRevert(AeacusPact.InvalidAddress.selector);
        new AeacusPact(admin, IERC20(address(usdc)), IPermit2(PERMIT2), address(0), MAX_DURATION);
        vm.expectRevert(AeacusPact.BadDeadlines.selector);
        new AeacusPact(admin, IERC20(address(usdc)), IPermit2(PERMIT2), verifierAddr, 0);
    }

    // ------------------------------------------------------------------ open

    function test_open_locksCapAndRecordsTerms() public {
        AeacusPact.OpenParams memory p = params(10e6, AeacusPact.Silence.Refund);
        bytes32 id = openDirect(p);
        assertEq(id, pact.pactIdFor(buyer, seller, 1, COND));
        assertEq(usdc.balanceOf(address(pact)), 10e6);
        AeacusPact.Pact memory s = pact.getPact(id);
        assertEq(uint8(s.state), uint8(AeacusPact.State.Funded));
        assertEq(s.verifier, verifierAddr);
        assertEq(s.cap, 10e6);
        assertEq(s.openedAt, block.timestamp);
    }

    function test_open_onlyBuyerMayCallDirectly() public {
        vm.prank(seller);
        vm.expectRevert(AeacusPact.Unauthorized.selector);
        pact.open(params(1e6, AeacusPact.Silence.Refund));
    }

    function test_open_rejectsBadTerms() public {
        AeacusPact.OpenParams memory p = params(0, AeacusPact.Silence.Refund);
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.InvalidAmount.selector);
        pact.open(p);

        p = params(1e6, AeacusPact.Silence.Refund);
        p.seller = buyer;
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.SelfDealing.selector);
        pact.open(p);

        p = params(1e6, AeacusPact.Silence.Refund);
        p.seller = address(0);
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.InvalidAddress.selector);
        pact.open(p);

        p = params(1e6, AeacusPact.Silence.None);
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.BadMeterTerms.selector);
        pact.open(p);

        p = params(1e6, AeacusPact.Silence.Refund);
        p.unitPrice = 5; // a price with no meter key
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.BadMeterTerms.selector);
        pact.open(p);

        p = meteredParams(1e6, 0); // a meter key with no price
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.BadMeterTerms.selector);
        pact.open(p);
    }

    function test_open_rejectsBadDeadlines() public {
        AeacusPact.OpenParams memory p = params(1e6, AeacusPact.Silence.Refund);
        p.verdictDeadline = uint64(block.timestamp); // not in the future
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.BadDeadlines.selector);
        pact.open(p);

        p = params(1e6, AeacusPact.Silence.Refund);
        p.verdictDeadline = uint64(block.timestamp + pact.MIN_VERDICT_WINDOW() - 1); // too little time for a verdict
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.BadDeadlines.selector);
        pact.open(p);

        p = params(1e6, AeacusPact.Silence.Refund);
        p.seller = address(pact); // payouts would mix with escrow
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.InvalidAddress.selector);
        pact.open(p);

        p = params(1e6, AeacusPact.Silence.Refund);
        p.settleDeadline = p.verdictDeadline; // must be strictly after
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.BadDeadlines.selector);
        pact.open(p);

        p = params(1e6, AeacusPact.Silence.Refund);
        p.settleDeadline = uint64(block.timestamp + MAX_DURATION + 1);
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.BadDeadlines.selector);
        pact.open(p);
    }

    function test_open_rejectsReusedPactId() public {
        AeacusPact.OpenParams memory p = params(1e6, AeacusPact.Silence.Refund);
        openDirect(p);
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.AlreadyExists.selector);
        pact.open(p);
    }

    function test_pactId_isBoundToChainAndContract() public {
        bytes32 here = pact.pactIdFor(buyer, seller, 1, COND);
        AeacusPact other = new AeacusPact(admin, IERC20(address(usdc)), IPermit2(PERMIT2), verifierAddr, MAX_DURATION);
        assertTrue(other.pactIdFor(buyer, seller, 1, COND) != here, "another deployment");
        vm.chainId(1);
        assertTrue(pact.pactIdFor(buyer, seller, 1, COND) != here, "another chain");
    }

    // --------------------------------------------------------- openWithPermit2

    function test_openWithPermit2_relayedByAnyone() public {
        AeacusPact.OpenParams memory p = params(10e6, AeacusPact.Silence.Refund);
        bytes memory sig = openPermitSig(p, 7, block.timestamp + 60, buyerPk);
        vm.prank(relayer);
        bytes32 id = pact.openWithPermit2(p, 7, block.timestamp + 60, sig);
        assertEq(uint8(pact.getPact(id).state), uint8(AeacusPact.State.Funded));
        assertEq(usdc.balanceOf(address(pact)), 10e6);
    }

    function test_openWithPermit2_termsCannotBeChanged() public {
        AeacusPact.OpenParams memory p = params(10e6, AeacusPact.Silence.Refund);
        bytes memory sig = openPermitSig(p, 7, block.timestamp + 60, buyerPk);

        // A relayer that tries to stretch the deadlines, switch the silence policy or change the seller fails.
        AeacusPact.OpenParams memory tampered = p;
        tampered.settleDeadline = p.settleDeadline + 1;
        vm.prank(relayer);
        vm.expectRevert();
        pact.openWithPermit2(tampered, 7, block.timestamp + 60, sig);

        tampered = params(10e6, AeacusPact.Silence.Pay);
        vm.prank(relayer);
        vm.expectRevert();
        pact.openWithPermit2(tampered, 7, block.timestamp + 60, sig);

        tampered = params(10e6, AeacusPact.Silence.Refund);
        tampered.seller = relayer;
        vm.prank(relayer);
        vm.expectRevert();
        pact.openWithPermit2(tampered, 7, block.timestamp + 60, sig);
        assertEq(usdc.balanceOf(address(pact)), 0);
    }

    function test_openWithPermit2_rejectsOtherSigner() public {
        AeacusPact.OpenParams memory p = params(10e6, AeacusPact.Silence.Refund);
        bytes memory sig = openPermitSig(p, 7, block.timestamp + 60, sellerPk);
        vm.expectRevert();
        pact.openWithPermit2(p, 7, block.timestamp + 60, sig);
    }

    function test_openWithPermit2_nonceIsSingleUse() public {
        AeacusPact.OpenParams memory p = params(10e6, AeacusPact.Silence.Refund);
        bytes memory sig = openPermitSig(p, 7, block.timestamp + 60, buyerPk);
        pact.openWithPermit2(p, 7, block.timestamp + 60, sig);
        // Same signature for a second pact (new nonce in the terms) is a different witness, and the permit
        // nonce is spent anyway.
        vm.expectRevert();
        pact.openWithPermit2(p, 7, block.timestamp + 60, sig);
    }

    function test_openWithPermit2_expired() public {
        AeacusPact.OpenParams memory p = params(10e6, AeacusPact.Silence.Refund);
        bytes memory sig = openPermitSig(p, 7, block.timestamp + 60, buyerPk);
        vm.warp(block.timestamp + 61);
        p.verdictDeadline += 61;
        p.settleDeadline += 61;
        vm.expectRevert();
        pact.openWithPermit2(p, 7, block.timestamp - 1, sig);
    }

    // --------------------------------------------------------------- verdict

    function test_allowPartial_thenSettle() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        recordAs(verifierPk, id, attestation(id, AeacusPact.Verdict.Allow, 7.5e6));
        assertEq(uint8(pact.getPact(id).state), uint8(AeacusPact.State.Allowed));

        uint256 sellerBefore = usdc.balanceOf(seller);
        uint256 buyerBefore = usdc.balanceOf(buyer);
        vm.prank(seller);
        pact.settle(id, 7.5e6);
        assertEq(usdc.balanceOf(seller) - sellerBefore, 7.5e6);
        assertEq(usdc.balanceOf(buyer) - buyerBefore, 2.5e6);
        assertEq(usdc.balanceOf(address(pact)), 0);
        assertEq(uint8(pact.getPact(id).state), uint8(AeacusPact.State.Settled));
        assertConserved(id);
    }

    function test_settle_sellerMayTakeLessThanAllowed() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        recordAs(verifierPk, id, attestation(id, AeacusPact.Verdict.Allow, 10e6));
        vm.prank(seller);
        pact.settle(id, 4e6);
        assertEq(pact.getPact(id).returnedToBuyer, 6e6);
        assertConserved(id);
    }

    function test_settle_cannotExceedAllowed() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        recordAs(verifierPk, id, attestation(id, AeacusPact.Verdict.Allow, 5e6));
        vm.prank(seller);
        vm.expectRevert(AeacusPact.InvalidAmount.selector);
        pact.settle(id, 5e6 + 1);
        vm.prank(seller);
        vm.expectRevert(AeacusPact.InvalidAmount.selector);
        pact.settle(id, 0);
    }

    function test_settle_onlySeller() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        recordAs(verifierPk, id, attestation(id, AeacusPact.Verdict.Allow, 5e6));
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.Unauthorized.selector);
        pact.settle(id, 5e6);
    }

    function test_settle_beforeVerdictFails() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        vm.prank(seller);
        vm.expectRevert(AeacusPact.InvalidState.selector);
        pact.settle(id, 1e6);
    }

    function test_verdict_rejectsWrongSigner() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        AeacusPact.VerdictAttestation memory a = attestation(id, AeacusPact.Verdict.Allow, 1e6);
        expectVerdictRevert(AeacusPact.BadSignature.selector, sellerPk, id, a);
    }

    function test_verdict_rejectsTamperedAmount() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        AeacusPact.VerdictAttestation memory a = attestation(id, AeacusPact.Verdict.Allow, 1e6);
        bytes memory sig = sign(verifierPk, pact.verdictDigest(a));
        a.amount = 10e6;
        vm.expectRevert(AeacusPact.BadSignature.selector);
        pact.recordVerdict(id, a, sig);
    }

    function test_verdict_bindings() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));

        AeacusPact.VerdictAttestation memory a = attestation(id, AeacusPact.Verdict.Allow, 1e6);
        a.conditionHash = keccak256("easier condition");
        expectVerdictRevert(AeacusPact.AttestationMismatch.selector, verifierPk, id, a);

        a = attestation(bytes32(uint256(1)), AeacusPact.Verdict.Allow, 1e6);
        expectVerdictRevert(AeacusPact.AttestationMismatch.selector, verifierPk, id, a);

        a = attestation(id, AeacusPact.Verdict.Allow, 1e6);
        a.issuedAt = uint64(block.timestamp + 1);
        expectVerdictRevert(AeacusPact.AttestationMismatch.selector, verifierPk, id, a);

        a = attestation(id, AeacusPact.Verdict.Allow, 1e6);
        a.issuedAt = uint64(block.timestamp - 1); // before the pact opened
        expectVerdictRevert(AeacusPact.AttestationMismatch.selector, verifierPk, id, a);

        a = attestation(id, AeacusPact.Verdict.Allow, 10e6 + 1);
        expectVerdictRevert(AeacusPact.InvalidAmount.selector, verifierPk, id, a);

        a = attestation(id, AeacusPact.Verdict.Allow, 0);
        expectVerdictRevert(AeacusPact.InvalidAmount.selector, verifierPk, id, a);

        a = attestation(id, AeacusPact.Verdict.Deny, 1);
        expectVerdictRevert(AeacusPact.InvalidAmount.selector, verifierPk, id, a);

        a = attestation(id, AeacusPact.Verdict.None, 0);
        expectVerdictRevert(AeacusPact.AttestationMismatch.selector, verifierPk, id, a);
    }

    function test_verdict_onlyOnce() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        recordAs(verifierPk, id, attestation(id, AeacusPact.Verdict.Allow, 1e6));
        AeacusPact.VerdictAttestation memory again = attestation(id, AeacusPact.Verdict.Deny, 0);
        expectVerdictRevert(AeacusPact.InvalidState.selector, verifierPk, id, again);
    }

    function test_verdict_closedAfterDeadline() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        vm.warp(block.timestamp + 10 minutes + 1);
        AeacusPact.VerdictAttestation memory a = attestation(id, AeacusPact.Verdict.Allow, 1e6);
        expectVerdictRevert(AeacusPact.VerdictWindowClosed.selector, verifierPk, id, a);
    }

    function test_verdict_unknownPact() public {
        AeacusPact.VerdictAttestation memory a = attestation(bytes32(uint256(9)), AeacusPact.Verdict.Allow, 1e6);
        expectVerdictRevert(AeacusPact.PactNotFound.selector, verifierPk, bytes32(uint256(9)), a);
    }

    // -------------------------------------------------------------- release

    function test_deny_thenRelease() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Pay));
        recordAs(verifierPk, id, attestation(id, AeacusPact.Verdict.Deny, 0));
        vm.prank(seller);
        vm.expectRevert(AeacusPact.InvalidState.selector);
        pact.settle(id, 1e6);

        uint256 before = usdc.balanceOf(buyer);
        vm.prank(relayer); // anyone
        pact.release(id);
        assertEq(usdc.balanceOf(buyer) - before, 10e6);
        assertEq(uint8(pact.getPact(id).state), uint8(AeacusPact.State.Released));
        assertConserved(id);

        vm.expectRevert(AeacusPact.InvalidState.selector);
        pact.release(id);
    }

    function test_silenceRefund_releaseAfterVerdictDeadline() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        vm.expectRevert(AeacusPact.NotReleasable.selector);
        pact.release(id);
        vm.warp(block.timestamp + 10 minutes);
        vm.expectRevert(AeacusPact.NotReleasable.selector);
        pact.release(id); // the deadline itself is still inside the window
        vm.warp(block.timestamp + 1);
        pact.release(id);
        assertEq(usdc.balanceOf(buyer), 1_000e6);
    }

    function test_silencePay_sellerSettlesUpToCap() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Pay));
        vm.prank(seller);
        vm.expectRevert(AeacusPact.InvalidState.selector);
        pact.settle(id, 10e6);

        vm.warp(block.timestamp + 10 minutes + 1);
        vm.expectRevert(AeacusPact.NotReleasable.selector);
        pact.release(id); // silence = pay: no release before the settle deadline

        vm.prank(seller);
        pact.settle(id, 10e6);
        assertEq(pact.getPact(id).paidToSeller, 10e6);
        assertConserved(id);
    }

    function test_settleDeadline_releasesEvenWhenAllowed() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        recordAs(verifierPk, id, attestation(id, AeacusPact.Verdict.Allow, 10e6));
        vm.warp(block.timestamp + 1 hours + 1);
        vm.prank(seller);
        vm.expectRevert(AeacusPact.SettleWindowClosed.selector);
        pact.settle(id, 10e6);
        pact.release(id);
        assertEq(pact.getPact(id).returnedToBuyer, 10e6);
    }

    // ------------------------------------------------------------ settleBySig

    function test_settleBySig_relayed() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        recordAs(verifierPk, id, attestation(id, AeacusPact.Verdict.Allow, 6e6));
        uint64 deadline = uint64(block.timestamp + 60);
        bytes memory sig = settleSig(id, 6e6, deadline, sellerPk);
        vm.prank(relayer);
        pact.settleBySig(id, 6e6, deadline, sig);
        assertEq(pact.getPact(id).paidToSeller, 6e6);

        vm.expectRevert(AeacusPact.InvalidState.selector);
        pact.settleBySig(id, 6e6, deadline, sig); // replay
    }

    function test_settleBySig_rejectsOthers() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        recordAs(verifierPk, id, attestation(id, AeacusPact.Verdict.Allow, 6e6));
        uint64 deadline = uint64(block.timestamp + 60);

        bytes memory buyerSig = settleSig(id, 6e6, deadline, buyerPk);
        vm.expectRevert(AeacusPact.BadSignature.selector);
        pact.settleBySig(id, 6e6, deadline, buyerSig);

        bytes memory sig = settleSig(id, 5e6, deadline, sellerPk);
        vm.expectRevert(AeacusPact.BadSignature.selector);
        pact.settleBySig(id, 6e6, deadline, sig); // amount changed

        vm.warp(deadline + 1);
        vm.expectRevert(AeacusPact.SignatureExpired.selector);
        pact.settleBySig(id, 5e6, deadline, sig);
    }

    // ----------------------------------------------------------------- meter

    function test_meter_closeWithVoucher() public {
        bytes32 id = openDirect(meteredParams(10e6, 0.25e6));
        bytes memory voucher = sign(meterPk, pact.usageDigest(id, 12));
        vm.prank(seller);
        pact.closeMeter(id, 12, voucher);
        AeacusPact.Pact memory s = pact.getPact(id);
        assertEq(s.paidToSeller, 3e6);
        assertEq(s.returnedToBuyer, 7e6);
        assertConserved(id);
    }

    function test_meter_rules() public {
        bytes32 id = openDirect(meteredParams(10e6, 0.25e6));

        AeacusPact.VerdictAttestation memory a = attestation(id, AeacusPact.Verdict.Allow, 1e6);
        expectVerdictRevert(AeacusPact.IsMetered.selector, verifierPk, id, a);

        vm.prank(seller);
        vm.expectRevert(AeacusPact.IsMetered.selector);
        pact.settle(id, 1e6);

        bytes memory tooMuch = sign(meterPk, pact.usageDigest(id, 41)); // 10.25 > cap
        vm.prank(seller);
        vm.expectRevert(AeacusPact.InvalidAmount.selector);
        pact.closeMeter(id, 41, tooMuch);

        bytes memory wrongKey = sign(buyerPk, pact.usageDigest(id, 4));
        vm.prank(seller);
        vm.expectRevert(AeacusPact.BadSignature.selector);
        pact.closeMeter(id, 4, wrongKey);

        bytes memory four = sign(meterPk, pact.usageDigest(id, 4));
        vm.prank(seller);
        vm.expectRevert(AeacusPact.BadSignature.selector);
        pact.closeMeter(id, 5, four); // units changed

        vm.prank(buyer);
        vm.expectRevert(AeacusPact.Unauthorized.selector);
        pact.closeMeter(id, 4, four);

        // Metered pacts have no silence release; only the settle deadline releases them.
        vm.warp(block.timestamp + 10 minutes + 1);
        vm.expectRevert(AeacusPact.NotReleasable.selector);
        pact.release(id);
        vm.warp(block.timestamp + 1 hours);
        pact.release(id);
        assertConserved(id);
    }

    function test_meter_closeOnVerdictPactFails() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        vm.prank(seller);
        vm.expectRevert(AeacusPact.NotMetered.selector);
        pact.closeMeter(id, 1, "");
    }

    function test_closeMeterBySig_relayed() public {
        bytes32 id = openDirect(meteredParams(10e6, 1e6));
        bytes memory voucher = sign(meterPk, pact.usageDigest(id, 3));
        uint64 deadline = uint64(block.timestamp + 60);
        vm.prank(relayer);
        pact.closeMeterBySig(id, 3, voucher, deadline, closeMeterSig(id, 3, deadline, sellerPk));
        assertEq(pact.getPact(id).paidToSeller, 3e6);

        bytes32 id2 = openDirect(
            AeacusPact.OpenParams({
                buyer: buyer,
                seller: seller,
                cap: 10e6,
                nonce: 2,
                conditionHash: COND,
                unitPrice: 1e6,
                meterKey: meterKey,
                silence: AeacusPact.Silence.Refund,
                verdictDeadline: uint64(block.timestamp + 10 minutes),
                settleDeadline: uint64(block.timestamp + 1 hours)
            })
        );
        bytes memory voucher2 = sign(meterPk, pact.usageDigest(id2, 3));
        bytes memory notSeller = closeMeterSig(id2, 3, deadline, buyerPk);
        vm.expectRevert(AeacusPact.BadSignature.selector);
        pact.closeMeterBySig(id2, 3, voucher2, deadline, notSeller);
    }

    // ------------------------------------------------------------------- pay

    function test_pay_directAndWithPermit2() public {
        AeacusPact.PayParams memory p =
            AeacusPact.PayParams({buyer: buyer, seller: seller, amount: 2e6, nonce: 9, conditionHash: COND});
        uint256 before = usdc.balanceOf(seller);
        vm.prank(buyer);
        bytes32 id = pact.pay(p);
        assertEq(usdc.balanceOf(seller) - before, 2e6);
        AeacusPact.Pact memory s = pact.getPact(id);
        assertEq(uint8(s.state), uint8(AeacusPact.State.Paid));
        assertEq(s.paidToSeller, 2e6);

        vm.expectRevert(AeacusPact.InvalidState.selector);
        pact.release(id);
        vm.prank(seller);
        vm.expectRevert(AeacusPact.InvalidState.selector);
        pact.settle(id, 1);

        AeacusPact.PayParams memory p2 =
            AeacusPact.PayParams({buyer: buyer, seller: seller, amount: 3e6, nonce: 10, conditionHash: COND});
        bytes memory sig = payPermitSig(p2, 1, block.timestamp + 60, buyerPk);
        vm.prank(relayer);
        pact.payWithPermit2(p2, 1, block.timestamp + 60, sig);
        assertEq(usdc.balanceOf(seller) - before, 5e6);

        // Escrow and exact pacts share one id space.
        AeacusPact.OpenParams memory o = params(1e6, AeacusPact.Silence.Refund);
        o.nonce = 9;
        vm.prank(buyer);
        vm.expectRevert(AeacusPact.AlreadyExists.selector);
        pact.open(o);
    }

    function test_payWithPermit2_amountCannotBeChanged() public {
        AeacusPact.PayParams memory p =
            AeacusPact.PayParams({buyer: buyer, seller: seller, amount: 3e6, nonce: 10, conditionHash: COND});
        bytes memory sig = payPermitSig(p, 1, block.timestamp + 60, buyerPk);
        p.amount = 30e6;
        vm.expectRevert();
        pact.payWithPermit2(p, 1, block.timestamp + 60, sig);
    }

    // --------------------------------------------------------- frozen payout

    function test_frozenBuyer_doesNotBlockSeller() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        recordAs(verifierPk, id, attestation(id, AeacusPact.Verdict.Allow, 6e6));
        usdc.setFrozen(buyer, true);
        uint256 before = usdc.balanceOf(seller);
        vm.prank(seller);
        pact.settle(id, 6e6);
        assertEq(usdc.balanceOf(seller) - before, 6e6);
        assertEq(pact.owed(buyer), 4e6);
        assertEq(pact.totalOwed(), 4e6);
        assertEq(usdc.balanceOf(address(pact)), 4e6);

        usdc.setFrozen(buyer, false);
        vm.prank(buyer);
        pact.claim();
        assertEq(pact.owed(buyer), 0);
        assertEq(usdc.balanceOf(address(pact)), 0);

        vm.prank(buyer);
        vm.expectRevert(AeacusPact.NothingOwed.selector);
        pact.claim();
    }

    function test_frozenSeller_doesNotBlockRelease() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        recordAs(verifierPk, id, attestation(id, AeacusPact.Verdict.Allow, 10e6));
        usdc.setFrozen(seller, true);
        vm.prank(seller);
        pact.settle(id, 10e6);
        assertEq(pact.owed(seller), 10e6);
        assertConserved(id);
    }

    // ----------------------------------------------------------------- admin

    function test_admin_rotatesVerifierForNewPactsOnly() public {
        bytes32 id = openDirect(params(10e6, AeacusPact.Silence.Refund));
        address newVerifier = vm.addr(0xBEEF);

        vm.expectRevert(AeacusPact.Unauthorized.selector);
        pact.setVerifier(newVerifier);

        vm.prank(admin);
        pact.setVerifier(newVerifier);
        assertEq(pact.getPact(id).verifier, verifierAddr);

        // The old verifier still decides the open pact; the new one cannot.
        AeacusPact.VerdictAttestation memory a = attestation(id, AeacusPact.Verdict.Allow, 1e6);
        expectVerdictRevert(AeacusPact.BadSignature.selector, 0xBEEF, id, a);
        recordAs(verifierPk, id, a);
    }

    function test_admin_twoStepTransfer() public {
        vm.prank(admin);
        pact.transferAdmin(relayer);
        assertEq(pact.admin(), admin);
        vm.prank(seller);
        vm.expectRevert(AeacusPact.Unauthorized.selector);
        pact.acceptAdmin();
        vm.prank(relayer);
        pact.acceptAdmin();
        assertEq(pact.admin(), relayer);
    }

    // ------------------------------------------------------------------ fuzz

    function testFuzz_conservation(uint96 cap, uint96 allowed, uint96 actual, bool deny) public {
        cap = uint96(bound(cap, 1, 1_000e6));
        allowed = uint96(bound(allowed, 1, cap));
        actual = uint96(bound(actual, 1, allowed));
        bytes32 id = openDirect(params(cap, AeacusPact.Silence.Refund));
        if (deny) {
            recordAs(verifierPk, id, attestation(id, AeacusPact.Verdict.Deny, 0));
            pact.release(id);
        } else {
            recordAs(verifierPk, id, attestation(id, AeacusPact.Verdict.Allow, allowed));
            vm.prank(seller);
            pact.settle(id, actual);
        }
        assertConserved(id);
        assertEq(usdc.balanceOf(address(pact)), 0);
        assertEq(usdc.balanceOf(buyer) + usdc.balanceOf(seller), 2_000e6);
    }

    function testFuzz_meter(uint96 cap, uint64 unitPrice, uint32 units) public {
        cap = uint96(bound(cap, 1, 1_000e6));
        unitPrice = uint64(bound(unitPrice, 1, cap));
        bytes32 id = openDirect(meteredParams(cap, unitPrice));
        bytes memory voucher = sign(meterPk, pact.usageDigest(id, units));
        vm.prank(seller);
        if (uint256(units) * unitPrice > cap) {
            vm.expectRevert(AeacusPact.InvalidAmount.selector);
            pact.closeMeter(id, units, voucher);
        } else {
            pact.closeMeter(id, units, voucher);
            assertConserved(id);
        }
    }
}
