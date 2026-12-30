// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Test} from "forge-std/Test.sol";

import {ContractRegistry} from "../src/ContractRegistry.sol";
import {TokenAmlChecker} from "../src/TokenAmlChecker.sol";
import {KycRegistry} from "../src/KycRegistry.sol";
import {LedgerForwarder} from "../src/LedgerForwarder.sol";
import {LedgerToken} from "../src/LedgerToken.sol";
import {AccountKind, IKycRegistry, VaspStatus} from "../src/interfaces/IKycRegistry.sol";

contract LedgerTokenTest is Test {
    uint256 private constant ALICE_KEY = 1;
    uint256 private constant VASP_B_SIGNER_KEY = 2;
    address private constant VASP_A_ADMIN = address(0xA1);
    address private constant VASP_B_ADMIN = address(0xB1);
    address private constant ISSUER = address(0x101);
    address private constant BOB = address(0x102);
    address private constant CAROL = address(0x103);
    uint256 private constant TREASURY_KEY = 3;
    address private immutable TREASURY = vm.addr(TREASURY_KEY);
    address private constant EXECUTOR = address(0x104);
    address private constant OUTSIDER = address(0x105);

    KycRegistry private registry;
    LedgerForwarder private forwarder;
    LedgerToken private token;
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

        ContractRegistry targets = new ContractRegistry(registry);
        forwarder = new LedgerForwarder(targets, address(this));
        token = new LedgerToken("JPYLA", "JPYLA", address(registry), address(forwarder), address(this));
        targets.setContract(
            address(token), ContractRegistry.Kind.MANAGED_CURRENCY, new TokenAmlChecker(registry, EXECUTOR), true
        );
        token.addAgent(ISSUER);
        vm.prank(ISSUER);
        token.mint(alice, 1_000);
    }

    function testTokenMetadataAndUnregisteredRecipient() public {
        assertEq(token.decimals(), 6);
        assertEq(token.identityRegistry(), address(registry));
        assertEq(token.onchainID(), address(0));
        assertEq(token.balanceOf(alice), 1_000);

        LedgerForwarder.ForwardRequestData memory request = _transfer(OUTSIDER, 1);
        vm.expectPartialRevert(LedgerForwarder.AmlCheckFailed.selector);
        forwarder.execute(request);
    }

    function testFuzzInactiveSenderCannotMoveFunds(uint8 rawCondition) public {
        uint256 condition = bound(rawCondition, 0, 3);
        if (condition == 0) {
            vm.prank(VASP_A_ADMIN);
            registry.suspendAccount(alice, bytes32(0));
        } else if (condition == 1) {
            registry.blocklist().blockAccount(alice, bytes32(0));
        } else if (condition == 2) {
            uint64 expiry = uint64(block.timestamp);
            vm.prank(VASP_A_ADMIN);
            registry.renewAccount(alice, expiry);
            vm.warp(expiry + 1);
        } else {
            registry.setVaspStatus(1, VaspStatus.SUSPENDED);
        }

        LedgerForwarder.ForwardRequestData memory request = _transfer(CAROL, 1);
        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.SignerNotAllowed.selector, alice));
        forwarder.execute(request);
        assertEq(token.balanceOf(alice), 1_000);
        assertEq(token.balanceOf(CAROL), 0);
    }

    function testBlockedRecipientCannotReceiveUntilUnblocked() public {
        LedgerForwarder.ForwardRequestData memory request = _transfer(BOB, 1);
        registry.blocklist().blockAccount(BOB, bytes32(0));
        vm.expectPartialRevert(LedgerForwarder.AmlCheckFailed.selector);
        forwarder.execute(request);
        vm.expectRevert(abi.encodeWithSelector(LedgerToken.AccountNotEligible.selector, BOB));
        vm.prank(ISSUER);
        token.mint(BOB, 1);
        registry.blocklist().unblockAccount(BOB);
        forwarder.execute(request);
        assertEq(token.balanceOf(BOB), 1);
    }

    function testCrossVaspTreasuryTransfers() public {
        forwarder.execute(_transfer(TREASURY, 100));
        forwarder.execute(_signRequest(TREASURY_KEY, abi.encodeCall(IERC20.transfer, (alice, 40))));
        assertEq(token.balanceOf(alice), 940);
        assertEq(token.balanceOf(TREASURY), 60);
    }

    function testDirectTransfersAndApprovalsUseCaller() public {
        vm.startPrank(alice);
        token.transfer(BOB, 10);
        token.approve(CAROL, 15);
        vm.stopPrank();
        vm.prank(CAROL);
        token.transferFrom(alice, BOB, 12);

        assertEq(token.balanceOf(alice), 978);
        assertEq(token.balanceOf(BOB), 22);
        assertEq(token.allowance(alice, CAROL), 3);
        assertEq(forwarder.chainHashes(alice), bytes32(0));
    }

    function testDirectTransferRespectsFreeze() public {
        vm.prank(ISSUER);
        token.setAddressFrozen(BOB, true);
        vm.expectRevert(abi.encodeWithSelector(LedgerToken.AccountFrozen.selector, BOB));
        vm.prank(alice);
        token.transfer(BOB, 1);
    }

    function testPartialAndFullFreezes() public {
        vm.prank(ISSUER);
        token.freezePartialTokens(alice, 800);
        LedgerForwarder.ForwardRequestData memory request = _transfer(CAROL, 201);
        vm.expectRevert(abi.encodeWithSelector(LedgerToken.InsufficientUnfrozenBalance.selector, alice, 200, 201));
        forwarder.execute(request);

        vm.startPrank(ISSUER);
        token.unfreezePartialTokens(alice, 1);
        vm.expectRevert(abi.encodeWithSelector(LedgerToken.InsufficientFrozenBalance.selector, alice, 799, 800));
        token.unfreezePartialTokens(alice, 800);
        token.setAddressFrozen(CAROL, true);
        vm.stopPrank();

        vm.expectRevert(abi.encodeWithSelector(LedgerToken.AccountFrozen.selector, CAROL));
        forwarder.execute(request);

        vm.startPrank(ISSUER);
        token.setAddressFrozen(CAROL, false);
        token.setAddressFrozen(alice, true);
        vm.stopPrank();
        assertTrue(token.isFrozen(alice));
        vm.expectRevert(abi.encodeWithSelector(LedgerToken.AccountFrozen.selector, alice));
        forwarder.execute(request);
    }

    function testPauseStopsForwardedTransfer() public {
        LedgerForwarder.ForwardRequestData memory request = _transfer(BOB, 1);
        vm.prank(ISSUER);
        token.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        forwarder.execute(request);
        assertEq(token.balanceOf(BOB), 0);
        assertEq(forwarder.chainHashes(alice), bytes32(0));
    }

    function testForcedTransferAndBurnReleaseFrozenShortfall() public {
        registry.blocklist().blockAccount(alice, bytes32(0));
        vm.startPrank(ISSUER);
        token.freezePartialTokens(alice, 900);
        token.setAddressFrozen(alice, true);
        token.setAddressFrozen(BOB, true);
        token.pause();

        vm.expectRevert(abi.encodeWithSelector(LedgerToken.AccountNotEligible.selector, OUTSIDER));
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
        registry.blocklist().unblockAccount(alice);
        forwarder.execute(_transfer(BOB, 1));
    }

    function testAgentAndMintPermissions() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, OUTSIDER));
        vm.prank(OUTSIDER);
        token.addAgent(OUTSIDER);
        vm.expectRevert(abi.encodeWithSelector(LedgerToken.NotAgent.selector, address(this)));
        token.mint(BOB, 1);

        vm.startPrank(ISSUER);
        vm.expectRevert(abi.encodeWithSelector(LedgerToken.AccountNotEligible.selector, OUTSIDER));
        token.mint(OUTSIDER, 1);
        token.setAddressFrozen(BOB, true);
        vm.expectRevert(abi.encodeWithSelector(LedgerToken.AccountFrozen.selector, BOB));
        token.mint(BOB, 1);
        token.setAddressFrozen(BOB, false);
        token.pause();
        token.mint(BOB, 2);
        vm.stopPrank();

        assertEq(token.balanceOf(BOB), 2);
        token.removeAgent(ISSUER);
        assertFalse(token.isAgent(ISSUER));
        vm.expectRevert(abi.encodeWithSelector(LedgerToken.NotAgent.selector, ISSUER));
        vm.prank(ISSUER);
        token.unpause();
    }

    function testForwarderHonorsSignerAndRefusesBlockedApprovalsAndTransfers() public {
        LedgerForwarder.ForwardRequestData memory transfer = _signRequest(abi.encodeCall(IERC20.transfer, (CAROL, 10)));
        LedgerForwarder.ForwardRequestData memory approval =
            _signRequest(abi.encodeCall(IERC20.approve, (EXECUTOR, 20)));
        registry.blocklist().blockAccount(alice, bytes32(0));

        bytes memory notAllowed = abi.encodeWithSelector(LedgerForwarder.SignerNotAllowed.selector, alice);
        vm.expectRevert(notAllowed);
        forwarder.execute(transfer);
        vm.expectRevert(notAllowed);
        forwarder.execute(approval);

        assertEq(token.balanceOf(alice), 1_000);
        assertEq(token.balanceOf(CAROL), 0);
        assertEq(token.allowance(alice, EXECUTOR), 0);
        assertEq(forwarder.chainHashes(alice), bytes32(0));

        registry.blocklist().unblockAccount(alice);
        forwarder.execute(transfer);
        assertEq(token.balanceOf(alice), 990);
        assertEq(token.balanceOf(CAROL), 10);
    }

    function testForwardedTransferChecksEachHolderOnce() public {
        LedgerForwarder.ForwardRequestData memory transfer = _signRequest(abi.encodeCall(IERC20.transfer, (BOB, 10)));
        vm.expectCall(address(registry), abi.encodeCall(IKycRegistry.isHolder, (alice)), 1);
        vm.expectCall(address(registry), abi.encodeCall(IKycRegistry.isHolder, (BOB)), 1);
        forwarder.execute(transfer);
        assertEq(token.balanceOf(BOB), 10);
    }

    function testDirectTransferFromIgnoresAppendedSigner() public {
        forwarder.execute(_signRequest(abi.encodeCall(IERC20.approve, (EXECUTOR, 10))));
        vm.prank(OUTSIDER);
        (bool ok, bytes memory reason) =
            address(token).call(abi.encodePacked(abi.encodeCall(IERC20.transferFrom, (alice, BOB, 10)), EXECUTOR));
        assertFalse(ok);
        assertEq(reason, abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, OUTSIDER, 0, 10));
        assertEq(token.allowance(alice, EXECUTOR), 10);

        vm.prank(EXECUTOR);
        token.transferFrom(alice, BOB, 10);
        assertEq(token.allowance(alice, EXECUTOR), 0);
        assertEq(token.balanceOf(BOB), 10);
    }

    function testForwardedTransferFromUsesSignerAllowance() public {
        LedgerForwarder.ForwardRequestData memory request =
            _signRequest(abi.encodeCall(IERC20.transferFrom, (BOB, CAROL, 1)));
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, alice, 0, 1));
        forwarder.execute(request);
    }

    function testForwarderChecksRecipientAndTransferFromOwner() public {
        LedgerForwarder.ForwardRequestData memory transfer = _signRequest(abi.encodeCall(IERC20.transfer, (BOB, 10)));
        LedgerForwarder.ForwardRequestData memory delegated =
            _signRequest(abi.encodeCall(IERC20.transferFrom, (BOB, CAROL, 1)));
        assertTrue(forwarder.verify(transfer));
        assertTrue(forwarder.verify(delegated));
        registry.blocklist().blockAccount(BOB, bytes32(0));
        assertFalse(forwarder.verify(transfer));
        assertFalse(forwarder.verify(delegated));
        vm.expectPartialRevert(LedgerForwarder.AmlCheckFailed.selector);
        forwarder.execute(transfer);
        vm.expectPartialRevert(LedgerForwarder.AmlCheckFailed.selector);
        forwarder.execute(delegated);
        assertEq(forwarder.chainHashes(alice), bytes32(0));
        assertEq(token.balanceOf(alice), 1000);
    }

    function testUnknownOrTruncatedTokenCallsAreNotApproved() public view {
        assertFalse(forwarder.verify(_signRequest(abi.encodeCall(IERC20.balanceOf, (BOB)))));
        assertFalse(forwarder.verify(_signRequest(abi.encodePacked(IERC20.transfer.selector))));
        assertFalse(forwarder.verify(_signRequest(abi.encodeCall(IERC20.approve, (BOB, 1)))));
    }

    function _transfer(address to, uint256 amount) private view returns (LedgerForwarder.ForwardRequestData memory) {
        return _signRequest(abi.encodeCall(IERC20.transfer, (to, amount)));
    }

    function _signRequest(bytes memory data) private view returns (LedgerForwarder.ForwardRequestData memory) {
        return _signRequest(ALICE_KEY, data);
    }

    function _signRequest(uint256 key, bytes memory data)
        private
        view
        returns (LedgerForwarder.ForwardRequestData memory request)
    {
        address signer = vm.addr(key);
        uint48 deadline = 2_000;
        uint256 gasLimit = 200_000;
        request = LedgerForwarder.ForwardRequestData({
            from: signer,
            to: address(token),
            value: 0,
            gas: gasLimit,
            deadline: deadline,
            data: data,
            requestId: bytes16(uint128(1)),
            prevChainHash: forwarder.chainHashes(signer),
            signature: ""
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, forwarder.hashRequest(request));
        request.signature = abi.encodePacked(r, s, v);
    }
}
