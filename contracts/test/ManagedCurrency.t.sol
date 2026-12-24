// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Test} from "forge-std/Test.sol";

import {KycRegistry} from "../src/KycRegistry.sol";
import {LedgerForwarder} from "../src/LedgerForwarder.sol";
import {ManagedCurrency} from "../src/ManagedCurrency.sol";
import {TravelRuleCompliance} from "../src/TravelRuleCompliance.sol";
import {AccountKind, IKycRegistry, VaspStatus} from "../src/interfaces/IKycRegistry.sol";
import {ITravelRuleCompliance, TravelRuleAttestation} from "../src/interfaces/ITravelRuleCompliance.sol";

contract ManagedCurrencyTest is Test {
    uint256 private constant ALICE_KEY = 1;
    uint256 private constant VASP_B_SIGNER_KEY = 2;
    address private constant VASP_A_ADMIN = address(0xA1);
    address private constant VASP_B_ADMIN = address(0xB1);
    address private constant ISSUER = address(0x101);
    address private constant BOB = address(0x102);
    address private constant CAROL = address(0x103);
    address private constant TREASURY = address(0x104);
    address private constant OUTSIDER = address(0x105);

    KycRegistry private registry;
    LedgerForwarder private forwarder;
    TravelRuleCompliance private compliance;
    ManagedCurrency private token;
    address private alice;

    function setUp() public {
        vm.warp(1000);
        alice = vm.addr(ALICE_KEY);
        KycRegistry implementation = new KycRegistry(address(0));
        registry = KycRegistry(
            address(new ERC1967Proxy(address(implementation), abi.encodeCall(IKycRegistry.initialize, (address(this)))))
        );
        registry.registerVasp(0, address(this), address(this), "ledgerA Network", "", 1);
        registry.registerVasp(1, VASP_A_ADMIN, VASP_A_ADMIN, "VASP A", "", 1);
        registry.registerVasp(2, VASP_B_ADMIN, vm.addr(VASP_B_SIGNER_KEY), "VASP B", "", 1);
        registry.registerOperatorAccount(ISSUER, 0, AccountKind.OPERATOR);
        vm.startPrank(VASP_A_ADMIN);
        registry.registerAccount(alice, AccountKind.CUSTOMER, 0);
        registry.registerAccount(CAROL, AccountKind.CUSTOMER, 0);
        vm.stopPrank();
        vm.startPrank(VASP_B_ADMIN);
        registry.registerAccount(BOB, AccountKind.CUSTOMER, 0);
        registry.registerAccount(TREASURY, AccountKind.VASP_TREASURY, 0);
        vm.stopPrank();

        forwarder = new LedgerForwarder(address(registry), address(this));
        compliance = new TravelRuleCompliance(address(registry), address(this));
        token = new ManagedCurrency(
            "Test Yen", "tJPY", address(registry), address(compliance), address(forwarder), address(this)
        );
        compliance.bindToken(address(token));
        token.addAgent(ISSUER);
        vm.prank(ISSUER);
        token.mint(alice, 1_000);
    }

    function testTokenMetadataAndUnregisteredRecipient() public {
        assertEq(token.decimals(), 6);
        assertEq(token.identityRegistry(), address(registry));
        assertEq(token.compliance(), address(compliance));
        assertEq(token.onchainID(), address(0));
        assertEq(token.balanceOf(alice), 1_000);

        LedgerForwarder.ForwardRequestData memory req = _payment(OUTSIDER, 1, "");
        vm.expectRevert(abi.encodeWithSelector(ManagedCurrency.AccountNotEligible.selector, OUTSIDER));
        forwarder.execute(req);
    }

    function testFuzzInactiveSenderCannotMoveFunds(uint8 rawCondition) public {
        uint256 condition = bound(rawCondition, 0, 3);
        if (condition == 0) {
            vm.prank(VASP_A_ADMIN);
            registry.suspendAccount(alice, bytes32(0));
        } else if (condition == 1) {
            registry.blockAccount(alice, bytes32(0));
        } else if (condition == 2) {
            uint64 expiry = uint64(block.timestamp);
            vm.prank(VASP_A_ADMIN);
            registry.renewAccount(alice, expiry);
            vm.warp(expiry + 1);
        } else {
            registry.setVaspStatus(1, VaspStatus.SUSPENDED);
        }

        LedgerForwarder.ForwardRequestData memory req = _payment(CAROL, 1, "");
        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.SignerNotAllowed.selector, alice));
        forwarder.execute(req);
        assertEq(token.balanceOf(alice), 1_000);
        assertEq(token.balanceOf(CAROL), 0);
    }

    function testCrossVaspTransferRequiresOneFreshApproval() public {
        LedgerForwarder.ForwardRequestData memory req = _payment(BOB, 100, "");
        _expectTravelRuleRequired();
        forwarder.execute(req);

        TravelRuleAttestation memory attestation = _attestation(100);
        bytes memory signature = _signAttestation(attestation);
        req = _payment(BOB, 100, abi.encode(attestation, signature));
        vm.expectEmit(true, true, true, true, address(token));
        emit ManagedCurrency.TravelRuleTransfer(attestation.refId, alice, BOB, 100);
        forwarder.execute(req);
        assertEq(token.balanceOf(BOB), 100);
        assertEq(token.balanceOf(alice), 900);
        assertTrue(compliance.isUsed(attestation.refId));

        req = _payment(BOB, 100, abi.encode(attestation, signature));
        vm.expectRevert(
            abi.encodeWithSelector(ITravelRuleCompliance.AttestationAlreadyUsed.selector, attestation.refId)
        );
        forwarder.execute(req);
        LedgerForwarder.ForwardRequestData memory missing = _payment(BOB, 1, "");
        _expectTravelRuleRequired();
        forwarder.execute(missing);
    }

    function testRejectedTransferRollsBackAttestationConsumption() public {
        TravelRuleAttestation memory attestation = _attestation(100);
        bytes memory signature = _signAttestation(attestation);
        vm.prank(ISSUER);
        token.pause();

        LedgerForwarder.ForwardRequestData memory req = _payment(BOB, 100, abi.encode(attestation, signature));
        vm.expectRevert(Pausable.EnforcedPause.selector);
        forwarder.execute(req);
        assertFalse(compliance.isUsed(attestation.refId));
        assertEq(token.balanceOf(BOB), 0);

        vm.prank(ISSUER);
        token.unpause();
        forwarder.execute(req);
        assertTrue(compliance.isUsed(attestation.refId));
    }

    function testNoDirectOrAllowanceBypass() public {
        vm.startPrank(alice);
        vm.expectRevert(ManagedCurrency.InvalidAuthorization.selector);
        token.transfer(CAROL, 1);
        vm.expectRevert(ManagedCurrency.InvalidAuthorization.selector);
        token.transferWithChainHash(alice, CAROL, 1, bytes32(0), "");
        token.approve(OUTSIDER, 50);
        vm.stopPrank();
        vm.prank(OUTSIDER);
        vm.expectRevert(ManagedCurrency.InvalidAuthorization.selector);
        token.transferFrom(alice, CAROL, 50);
        forwarder.execute(_payment(TREASURY, 100, ""));
        assertEq(token.balanceOf(TREASURY), 100);
        assertEq(token.balanceOf(alice), 900);
    }

    function testSignedDebitCannotSubstituteAnotherCustomerOfTheSameVasp() public {
        LedgerForwarder.ForwardRequestData memory req =
            _signRequest(abi.encodeCall(ManagedCurrency.transferWithChainHash, (CAROL, alice, 10, bytes32(0), "")));
        vm.expectRevert(ManagedCurrency.InvalidAuthorization.selector);
        forwarder.execute(req);
        assertEq(forwarder.vaspChainHashes(1), bytes32(0));
        assertEq(forwarder.activeRequestId(alice), bytes16(0));
    }

    function testSignedTransferChecksInnerPredecessorAndNonce() public {
        LedgerForwarder.ForwardRequestData memory req = _signRequest(
            abi.encodeCall(ManagedCurrency.transferWithChainHash, (alice, CAROL, 10, bytes32(uint256(1)), ""))
        );
        vm.expectPartialRevert(ManagedCurrency.InvalidChainHash.selector);
        forwarder.execute(req);
        assertFalse(token.authorizationState(alice, req.requestId));
        req = _payment(CAROL, 10, "");
        forwarder.execute(req);
        assertTrue(token.authorizationState(alice, req.requestId));
        bytes32 first = forwarder.chainHashes(alice);
        req = _payment(CAROL, 10, "");
        req.requestId = bytes16(uint128(1));
        req = _signed(ALICE_KEY, req);
        vm.expectRevert(ManagedCurrency.AuthorizationAlreadyUsed.selector);
        forwarder.execute(req);
        assertEq(forwarder.chainHashes(alice), first);
    }

    function testVaspOrderSpansCustomersAndCurrencies() public {
        uint256 otherKey = 33;
        address other = vm.addr(otherKey);
        vm.prank(VASP_A_ADMIN);
        registry.registerAccount(other, AccountKind.CUSTOMER, 0);
        ManagedCurrency usd = new ManagedCurrency(
            "Test Dollar", "tUSD", address(registry), address(compliance), address(forwarder), address(this)
        );
        compliance.bindToken(address(usd));
        usd.addAgent(ISSUER);
        vm.prank(ISSUER);
        usd.mint(other, 100);
        LedgerForwarder.ForwardRequestData memory first = _payment(CAROL, 10, "");
        bytes32 predecessor = forwarder.hashRequest(first);
        LedgerForwarder.ForwardRequestData memory second = LedgerForwarder.ForwardRequestData(
            other,
            address(usd),
            0,
            300000,
            predecessor,
            bytes16(uint128(2)),
            2000,
            abi.encodeCall(ManagedCurrency.transferWithChainHash, (other, CAROL, 25, predecessor, "")),
            ""
        );
        second = _signed(otherKey, second);
        vm.expectPartialRevert(LedgerForwarder.InvalidChainHash.selector);
        forwarder.execute(second);
        forwarder.execute(first);
        assertEq(forwarder.chainHashes(other), predecessor);
        forwarder.execute(second);
        assertEq(usd.balanceOf(CAROL), 25);
        assertEq(forwarder.chainHashes(alice), forwarder.hashRequest(second));
        assertEq(forwarder.vaspChainHashes(2), bytes32(0));
    }

    function testPartialAndFullFreezes() public {
        vm.prank(ISSUER);
        token.freezePartialTokens(alice, 800);
        LedgerForwarder.ForwardRequestData memory req = _payment(CAROL, 201, "");
        vm.expectRevert(abi.encodeWithSelector(ManagedCurrency.InsufficientUnfrozenBalance.selector, alice, 200, 201));
        forwarder.execute(req);
        req = _payment(CAROL, 1, "");

        vm.startPrank(ISSUER);
        token.unfreezePartialTokens(alice, 1);
        vm.expectRevert(abi.encodeWithSelector(ManagedCurrency.InsufficientFrozenBalance.selector, alice, 799, 800));
        token.unfreezePartialTokens(alice, 800);
        token.setAddressFrozen(CAROL, true);
        vm.stopPrank();

        vm.expectRevert(abi.encodeWithSelector(ManagedCurrency.AccountFrozen.selector, CAROL));
        forwarder.execute(req);

        vm.startPrank(ISSUER);
        token.setAddressFrozen(CAROL, false);
        token.setAddressFrozen(alice, true);
        vm.stopPrank();
        assertTrue(token.isFrozen(alice));
        vm.expectRevert(abi.encodeWithSelector(ManagedCurrency.AccountFrozen.selector, alice));
        forwarder.execute(req);
    }

    function testForcedTransferAndBurnReleaseFrozenShortfall() public {
        registry.blockAccount(alice, bytes32(0));
        vm.startPrank(ISSUER);
        token.freezePartialTokens(alice, 900);
        token.setAddressFrozen(alice, true);
        token.setAddressFrozen(BOB, true);
        token.pause();

        vm.expectRevert(abi.encodeWithSelector(ManagedCurrency.AccountNotEligible.selector, OUTSIDER));
        token.forcedTransfer(alice, OUTSIDER, 1);
        token.forcedTransfer(alice, BOB, 250);
        assertEq(token.balanceOf(alice), 750);
        assertEq(token.getFrozenTokens(alice), 750);
        assertEq(token.balanceOf(BOB), 250);
        token.burn(alice, 250);
        assertEq(token.balanceOf(alice), 500);
        assertEq(token.getFrozenTokens(alice), 500);

        token.unpause();
        token.setAddressFrozen(alice, false);
        token.setAddressFrozen(BOB, false);
        token.unfreezePartialTokens(alice, 500);
        vm.stopPrank();
        registry.unblockAccount(alice);
        LedgerForwarder.ForwardRequestData memory missing = _payment(BOB, 1, "");
        _expectTravelRuleRequired();
        forwarder.execute(missing);
    }

    function testAgentAndMintPermissions() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, OUTSIDER));
        vm.prank(OUTSIDER);
        token.addAgent(OUTSIDER);
        vm.expectRevert(abi.encodeWithSelector(ManagedCurrency.NotAgent.selector, address(this)));
        token.mint(BOB, 1);

        vm.startPrank(ISSUER);
        vm.expectRevert(abi.encodeWithSelector(ManagedCurrency.AccountNotEligible.selector, OUTSIDER));
        token.mint(OUTSIDER, 1);
        token.setAddressFrozen(BOB, true);
        vm.expectRevert(abi.encodeWithSelector(ManagedCurrency.AccountFrozen.selector, BOB));
        token.mint(BOB, 1);
        token.setAddressFrozen(BOB, false);
        token.pause();
        token.mint(BOB, 2);
        vm.stopPrank();

        assertEq(token.balanceOf(BOB), 2);
        token.removeAgent(ISSUER);
        assertFalse(token.isAgent(ISSUER));
        vm.expectRevert(abi.encodeWithSelector(ManagedCurrency.NotAgent.selector, ISSUER));
        vm.prank(ISSUER);
        token.unpause();
    }

    function testForwarderHonorsSignerAndRefusesBlockedApprovalsAndTransfers() public {
        LedgerForwarder.ForwardRequestData memory transfer = _payment(CAROL, 10, "");
        LedgerForwarder.ForwardRequestData memory approval =
            _signRequest(abi.encodeWithSignature("approve(address,uint256)", CAROL, 20));
        registry.blockAccount(alice, bytes32(0));

        bytes memory notAllowed = abi.encodeWithSelector(LedgerForwarder.SignerNotAllowed.selector, alice);
        vm.expectRevert(notAllowed);
        forwarder.execute(transfer);
        vm.expectRevert(notAllowed);
        forwarder.execute(approval);

        assertEq(token.balanceOf(alice), 1_000);
        assertEq(token.balanceOf(CAROL), 0);
        assertEq(token.allowance(alice, CAROL), 0);
        assertEq(forwarder.chainHashes(alice), bytes32(0));

        registry.unblockAccount(alice);
        forwarder.execute(transfer);
        assertEq(token.balanceOf(alice), 990);
        assertEq(token.balanceOf(CAROL), 10);
    }

    function _expectTravelRuleRequired() private {
        vm.expectRevert(abi.encodeWithSelector(ManagedCurrency.TravelRuleRequired.selector, alice, BOB));
    }

    function _attestation(uint256 amount) private view returns (TravelRuleAttestation memory) {
        return TravelRuleAttestation({
            refId: bytes32(uint256(7)),
            originator: alice,
            beneficiary: BOB,
            token: address(token),
            amount: amount,
            originatorVaspId: 1,
            beneficiaryVaspId: 2,
            expiry: 2_000
        });
    }

    function _signAttestation(TravelRuleAttestation memory attestation) private view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(VASP_B_SIGNER_KEY, compliance.hashAttestation(attestation));
        return abi.encodePacked(r, s, v);
    }

    function _payment(address to, uint256 amount, bytes memory proof)
        private
        view
        returns (LedgerForwarder.ForwardRequestData memory)
    {
        return _signRequest(
            abi.encodeCall(
                ManagedCurrency.transferWithChainHash, (alice, to, amount, forwarder.chainHashes(alice), proof)
            )
        );
    }

    function _signRequest(bytes memory data) private view returns (LedgerForwarder.ForwardRequestData memory request) {
        uint48 deadline = 2_000;
        uint256 gasLimit = 200_000;
        request = LedgerForwarder.ForwardRequestData({
            from: alice,
            to: address(token),
            value: 0,
            gas: gasLimit,
            deadline: deadline,
            data: data,
            requestId: bytes16(uint128(forwarder.chainHashes(alice) == bytes32(0) ? 1 : 2)),
            prevChainHash: forwarder.chainHashes(alice),
            signature: ""
        });
        return _signed(ALICE_KEY, request);
    }

    function _signed(uint256 key, LedgerForwarder.ForwardRequestData memory request)
        private
        view
        returns (LedgerForwarder.ForwardRequestData memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, forwarder.hashRequest(request));
        request.signature = abi.encodePacked(r, s, v);
        return request;
    }
}
