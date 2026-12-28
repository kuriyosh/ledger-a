// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Test} from "forge-std/Test.sol";

import {IBlocklist} from "../src/interfaces/IBlocklist.sol";
import {KycRegistry} from "../src/KycRegistry.sol";
import {
    AccountKind,
    AccountStatus,
    AccountView,
    IKycRegistry,
    VaspStatus,
    VaspView
} from "../src/interfaces/IKycRegistry.sol";

contract KycRegistryTest is Test {
    address private constant VASP_A_ADMIN = address(0xA1);
    address private constant VASP_B_ADMIN = address(0xB2);
    address private constant CUSTOMER = 0x1111111111111111111111111111111111111111;
    address private constant OTHER = address(0xF0);

    KycRegistry private registry;
    IBlocklist private blocklist;

    function setUp() public {
        vm.warp(1000);
        KycRegistry implementation = new KycRegistry(address(0x777));
        registry = KycRegistry(
            address(new ERC1967Proxy(address(implementation), abi.encodeCall(IKycRegistry.initialize, (address(this)))))
        );
        blocklist = registry.blocklist();
        registry.registerVasp(0, address(this), address(this), "ledgerA Network", "", 1);
        registry.registerVasp(1, VASP_A_ADMIN, address(0xA3), "VASP A", "https://a.example", 1);
        registry.registerVasp(2, VASP_B_ADMIN, address(0xB3), "VASP B", "https://b.example", 1);
    }

    function testForwardedAdminIsScopedToVaspAndCannotActAsConsortium() public {
        bytes memory callData = abi.encodeCall(registry.registerAccount, (CUSTOMER, AccountKind.CUSTOMER, 0));
        vm.prank(address(0x777));
        (bool ok,) = address(registry).call(bytes.concat(callData, bytes20(VASP_A_ADMIN)));
        assertTrue(ok);
        assertEq(registry.vaspOf(CUSTOMER), 1);
        bytes memory suspend = abi.encodeCall(registry.suspendAccount, (CUSTOMER, bytes32(0)));
        vm.prank(address(0x777));
        (ok,) = address(registry).call(bytes.concat(suspend, bytes20(VASP_B_ADMIN)));
        assertFalse(ok);
        vm.prank(OTHER);
        (ok,) = address(registry).call(bytes.concat(suspend, bytes20(VASP_A_ADMIN)));
        assertFalse(ok);
        vm.prank(address(0x777));
        (ok,) = address(registry)
            .call(bytes.concat(abi.encodeCall(registry.enableEnforcement, ()), bytes20(address(this))));
        assertFalse(ok);
    }

    function testStorageLayoutMatchesExecutionClientVectors() public {
        uint64 validUntil = 1200;
        vm.prank(VASP_A_ADMIN);
        registry.registerAccount(CUSTOMER, AccountKind.CUSTOMER, validUntil);

        bytes32 accountSlot = 0x0af8647d1a0890445823b07eb9e2efa4337166e6e4bd9cee280b017e0ec9696e;
        bytes32 vaspSlot = 0x5ef4ef46b66bf28de20f56d7769e17bd4003ba8f75d884139649b0c9bc4ca857;
        bytes32 flagsSlot = 0x8fe41602647df745ca7420aedc6edbf55eb356a7ee29e0fe07118b9b158f2e02;
        uint256 accountWord = 1 | (1 << 8) | (1 << 16) | (uint256(validUntil) << 48) | (1000 << 112);
        uint256 vaspWord = 1 | (uint256(uint160(VASP_A_ADMIN)) << 8) | (1000 << 168);

        assertEq(uint256(vm.load(address(registry), accountSlot)), accountWord);
        assertEq(uint256(vm.load(address(registry), vaspSlot)), vaspWord);
        assertEq(uint256(vm.load(address(registry), flagsSlot)), 0);

        registry.enableEnforcement();
        assertEq(uint256(vm.load(address(registry), flagsSlot)), 1);
        bytes32 listSlot = 0x8fe41602647df745ca7420aedc6edbf55eb356a7ee29e0fe07118b9b158f2e09;
        assertEq(address(uint160(uint256(vm.load(address(registry), listSlot)))), address(blocklist));
        blocklist.blockAccount(CUSTOMER, bytes32(0));
        assertEq(uint256(vm.load(address(blocklist), keccak256(abi.encode(CUSTOMER, uint256(0))))), 1);
        assertEq(uint256(vm.load(address(registry), accountSlot)), accountWord);
    }

    function testInitializationAndConsortiumTransfer() public {
        assertEq(registry.consortium(), address(this));
        vm.expectRevert(IKycRegistry.AlreadyInitialized.selector);
        registry.initialize(OTHER);

        vm.expectRevert(IKycRegistry.ZeroAddress.selector);
        registry.transferConsortium(address(0));

        uint64 previousVersion = registry.version();
        registry.transferConsortium(OTHER);
        assertEq(registry.version(), previousVersion + 1);
        assertEq(registry.consortium(), OTHER);

        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.NotConsortium.selector, address(this)));
        registry.enableEnforcement();
        vm.prank(OTHER);
        registry.enableEnforcement();
    }

    function testVaspAndHolderEligibilityAtExpiryAndSuspension() public {
        uint64 validUntil = 1100;
        vm.prank(VASP_A_ADMIN);
        registry.registerAccount(CUSTOMER, AccountKind.CUSTOMER, validUntil);
        registry.registerOperatorAccount(OTHER, 1, AccountKind.RELAYER);

        assertFalse(registry.enforcementEnabled());
        assertTrue(registry.isActive(CUSTOMER));
        assertTrue(registry.isVerified(CUSTOMER));
        assertTrue(registry.isActive(VASP_A_ADMIN));
        assertTrue(registry.isActive(OTHER));
        assertFalse(registry.isHolder(VASP_A_ADMIN));
        assertFalse(registry.isHolder(OTHER));

        vm.warp(validUntil);
        assertTrue(registry.isActive(CUSTOMER));
        vm.warp(validUntil + 1);
        assertFalse(registry.isActive(CUSTOMER));

        vm.prank(VASP_A_ADMIN);
        registry.renewAccount(CUSTOMER, 0);
        assertTrue(registry.isHolder(CUSTOMER));

        registry.setVaspStatus(1, VaspStatus.SUSPENDED);
        assertFalse(registry.isActive(CUSTOMER));
        assertFalse(registry.isActive(OTHER));
        assertFalse(registry.isVerified(CUSTOMER));

        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.VaspNotActive.selector, uint32(1)));
        vm.prank(VASP_A_ADMIN);
        registry.setVaspEndpoint("https://new.example");
        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.VaspNotActive.selector, uint32(1)));
        vm.prank(VASP_A_ADMIN);
        registry.registerAccount(address(0xA5), AccountKind.CUSTOMER, 0);

        registry.setVaspStatus(1, VaspStatus.ACTIVE);
        assertTrue(registry.isHolder(CUSTOMER));
    }

    function testNetworkVaspCannotBeSuspended() public {
        vm.expectRevert(IKycRegistry.SystemVaspCannotBeSuspended.selector);
        registry.setVaspStatus(0, VaspStatus.SUSPENDED);
        (bool found, uint32 id) = registry.vaspIdOfAdmin(address(this));
        assertTrue(found);
        assertEq(id, 0);
    }

    function testRegistryRoles() public {
        bytes memory notConsortium = abi.encodeWithSelector(IKycRegistry.NotConsortium.selector, VASP_A_ADMIN);
        vm.startPrank(VASP_A_ADMIN);
        vm.expectRevert(notConsortium);
        registry.registerVasp(3, OTHER, OTHER, "", "", 1);
        vm.expectRevert(notConsortium);
        registry.setVaspStatus(1, VaspStatus.SUSPENDED);
        vm.expectRevert(notConsortium);
        registry.setVaspKeys(1, VASP_A_ADMIN, OTHER);
        vm.expectRevert(notConsortium);
        registry.registerOperatorAccount(CUSTOMER, 1, AccountKind.OPERATOR);
        vm.expectRevert(notConsortium);
        blocklist.blockAccount(CUSTOMER, bytes32(0));
        vm.expectRevert(notConsortium);
        blocklist.unblockAccount(CUSTOMER);
        vm.expectRevert(notConsortium);
        registry.enableEnforcement();
        vm.expectRevert(notConsortium);
        registry.transferConsortium(OTHER);
        vm.stopPrank();

        bytes memory notAdmin = abi.encodeWithSelector(IKycRegistry.NotVaspAdmin.selector, OTHER);
        vm.startPrank(OTHER);
        vm.expectRevert(notAdmin);
        registry.registerAccount(CUSTOMER, AccountKind.CUSTOMER, 0);
        vm.expectRevert(notAdmin);
        registry.suspendAccount(CUSTOMER, bytes32(0));
        vm.expectRevert(notAdmin);
        registry.reinstateAccount(CUSTOMER);
        vm.expectRevert(notAdmin);
        registry.revokeAccount(CUSTOMER);
        vm.expectRevert(notAdmin);
        registry.renewAccount(CUSTOMER, 1200);
        vm.expectRevert(notAdmin);
        registry.setVaspEndpoint("https://new.example");
        vm.stopPrank();
    }

    function testAccountLifecycleAndTransferToAnotherVasp() public {
        vm.prank(VASP_A_ADMIN);
        registry.registerAccount(CUSTOMER, AccountKind.CUSTOMER, 1440);
        assertEq(registry.vaspOf(CUSTOMER), 1);

        vm.prank(VASP_B_ADMIN);
        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.AccountOfOtherVasp.selector, CUSTOMER, uint32(1)));
        registry.suspendAccount(CUSTOMER, bytes32(0));

        bytes32 reason = bytes32(uint256(9));
        uint64 nextVersion = registry.version() + 1;
        vm.expectEmit(true, true, true, true, address(registry));
        emit IKycRegistry.AccountUpdated(
            CUSTOMER, 1, AccountKind.CUSTOMER, AccountStatus.SUSPENDED, 1440, nextVersion, VASP_A_ADMIN, reason
        );
        vm.prank(VASP_A_ADMIN);
        registry.suspendAccount(CUSTOMER, reason);
        assertFalse(registry.isActive(CUSTOMER));

        vm.prank(VASP_A_ADMIN);
        registry.reinstateAccount(CUSTOMER);
        assertTrue(registry.isActive(CUSTOMER));

        blocklist.blockAccount(CUSTOMER, reason);
        vm.prank(VASP_A_ADMIN);
        registry.revokeAccount(CUSTOMER);
        assertFalse(registry.isHolder(CUSTOMER));

        vm.prank(VASP_B_ADMIN);
        registry.registerAccount(CUSTOMER, AccountKind.VASP_TREASURY, 0);
        assertEq(registry.vaspOf(CUSTOMER), 2);
        assertEq(uint8(registry.kindOf(CUSTOMER)), uint8(AccountKind.VASP_TREASURY));
        assertFalse(registry.isHolder(CUSTOMER));
        blocklist.unblockAccount(CUSTOMER);
        assertTrue(registry.isHolder(CUSTOMER));
    }

    function testFuzzInvalidAccountTransitions(uint8 rawStatus) public {
        AccountStatus status = AccountStatus(bound(rawStatus, 0, uint8(AccountStatus.REVOKED)));
        vm.assume(status != AccountStatus.RESERVED);
        _createAccountWithStatus(status);
        if (status != AccountStatus.ACTIVE) {
            _expectTransition(status, AccountStatus.SUSPENDED);
            vm.prank(VASP_A_ADMIN);
            registry.suspendAccount(CUSTOMER, bytes32(0));
            _expectTransition(status, AccountStatus.ACTIVE);
            vm.prank(VASP_A_ADMIN);
            registry.renewAccount(CUSTOMER, 1200);
        }
        if (status != AccountStatus.SUSPENDED) {
            _expectTransition(status, AccountStatus.ACTIVE);
            vm.prank(VASP_A_ADMIN);
            registry.reinstateAccount(CUSTOMER);
        }
        if (status != AccountStatus.ACTIVE && status != AccountStatus.SUSPENDED) {
            _expectTransition(status, AccountStatus.REVOKED);
            vm.prank(VASP_A_ADMIN);
            registry.revokeAccount(CUSTOMER);
        }
        if (status != AccountStatus.NONE && status != AccountStatus.REVOKED) {
            _expectTransition(status, AccountStatus.ACTIVE);
            vm.prank(VASP_A_ADMIN);
            registry.registerAccount(CUSTOMER, AccountKind.CUSTOMER, 0);
        }
        if (status != AccountStatus.NONE) {
            _expectTransition(status, AccountStatus.ACTIVE);
            registry.registerOperatorAccount(CUSTOMER, 1, AccountKind.OPERATOR);
        }
    }

    function testKeyRotationPreservesBlockedStateAndReplacesAdminRights() public {
        blocklist.blockAccount(VASP_A_ADMIN, bytes32(0));
        registry.setVaspKeys(1, VASP_A_ADMIN, address(0xA4));
        assertFalse(registry.isActive(VASP_A_ADMIN));
        assertEq(uint8(registry.getAccount(VASP_A_ADMIN).status), uint8(AccountStatus.ACTIVE));

        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.AccountOfOtherVasp.selector, VASP_B_ADMIN, uint32(2)));
        registry.setVaspKeys(1, VASP_B_ADMIN, address(0xA4));
        registry.setVaspKeys(1, OTHER, address(0xA5));
        assertTrue(blocklist.isBlocked(VASP_A_ADMIN));
        blocklist.unblockAccount(VASP_A_ADMIN);
        assertFalse(registry.isActive(VASP_A_ADMIN));
        assertTrue(registry.isActive(OTHER));
        assertFalse(registry.isHolder(OTHER));
        assertEq(registry.travelRuleSignerOf(1), address(0xA5));

        vm.prank(VASP_A_ADMIN);
        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.NotVaspAdmin.selector, VASP_A_ADMIN));
        registry.setVaspEndpoint("https://stale.example");

        vm.warp(1010);
        vm.prank(OTHER);
        registry.setVaspEndpoint("https://new.example");
        VaspView memory vasp = registry.getVasp(1);
        assertEq(vasp.admin, OTHER);
        assertEq(vasp.endpoint, "https://new.example");
        assertEq(vasp.updatedAt, 1010);
    }

    function testMaximumVaspIdAndRotation() public {
        uint32 id = type(uint32).max;
        registry.registerVasp(id, OTHER, OTHER, "Last", "", 1);
        (bool found, uint32 returned) = registry.vaspIdOfAdmin(OTHER);
        assertTrue(found);
        assertEq(returned, id);
        vm.prank(OTHER);
        registry.registerAccount(CUSTOMER, AccountKind.CUSTOMER, 0);
        assertEq(registry.vaspOf(CUSTOMER), id);
        assertTrue(registry.isHolder(CUSTOMER));

        address replacement = address(0xF1);
        registry.setVaspKeys(id, replacement, replacement);
        (found,) = registry.vaspIdOfAdmin(OTHER);
        assertFalse(found);
        (found, returned) = registry.vaspIdOfAdmin(replacement);
        assertTrue(found);
        assertEq(returned, id);
    }

    function testVaspAdminCannotChangeOperatorOrRelayerStatus() public {
        registry.registerOperatorAccount(CUSTOMER, 1, AccountKind.RELAYER);
        vm.startPrank(VASP_A_ADMIN);
        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.InvalidKind.selector, AccountKind.OPERATOR));
        registry.renewAccount(VASP_A_ADMIN, 3000);
        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.InvalidKind.selector, AccountKind.OPERATOR));
        registry.revokeAccount(VASP_A_ADMIN);
        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.InvalidKind.selector, AccountKind.RELAYER));
        registry.revokeAccount(CUSTOMER);
        vm.stopPrank();

        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.AccountOfOtherVasp.selector, VASP_A_ADMIN, uint32(1)));
        vm.prank(VASP_B_ADMIN);
        registry.registerAccount(VASP_A_ADMIN, AccountKind.CUSTOMER, 0);
    }

    function testAdminRotationRevokesPreviousSendAuthority() public {
        uint64 version = registry.version() + 1;
        vm.expectEmit(true, true, true, true, address(registry));
        emit IKycRegistry.AccountUpdated(
            VASP_A_ADMIN, 1, AccountKind.OPERATOR, AccountStatus.REVOKED, 0, version, address(this), bytes32(0)
        );
        registry.setVaspKeys(1, OTHER, OTHER);
        assertFalse(registry.isActive(VASP_A_ADMIN));
        assertTrue(registry.isActive(OTHER));
        assertEq(uint8(registry.getAccount(VASP_A_ADMIN).status), uint8(AccountStatus.REVOKED));
    }

    function testBlockedAdminCannotRegisterAccounts() public {
        blocklist.blockAccount(VASP_A_ADMIN, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.NotVaspAdmin.selector, VASP_A_ADMIN));
        vm.prank(VASP_A_ADMIN);
        registry.registerAccount(CUSTOMER, AccountKind.CUSTOMER, 0);
    }

    function testBlocklistIsIndependentOfKycAndFollowsConsortium() public {
        uint64 version = registry.version();
        bytes32 reason = bytes32(uint256(1));
        vm.expectRevert(IBlocklist.ZeroAddress.selector);
        blocklist.blockAccount(address(0), reason);
        vm.expectEmit(true, true, false, true, address(blocklist));
        emit IBlocklist.BlocklistUpdated(CUSTOMER, true, address(this), reason);
        blocklist.blockAccount(CUSTOMER, reason);
        assertEq(registry.version(), version);
        assertTrue(blocklist.isBlocked(CUSTOMER));
        vm.expectRevert(abi.encodeWithSelector(IBlocklist.AlreadyBlocked.selector, CUSTOMER));
        blocklist.blockAccount(CUSTOMER, reason);

        vm.prank(VASP_A_ADMIN);
        registry.registerAccount(CUSTOMER, AccountKind.CUSTOMER, 1100);
        assertTrue(registry.isVerified(CUSTOMER));
        assertFalse(registry.isActive(CUSTOMER));
        assertFalse(registry.isHolder(CUSTOMER));

        registry.transferConsortium(OTHER);
        vm.expectRevert(abi.encodeWithSelector(IBlocklist.NotConsortium.selector, address(this)));
        blocklist.unblockAccount(CUSTOMER);
        vm.warp(1101);
        vm.expectEmit(true, true, false, true, address(blocklist));
        emit IBlocklist.BlocklistUpdated(CUSTOMER, false, OTHER, bytes32(0));
        vm.startPrank(OTHER);
        blocklist.unblockAccount(CUSTOMER);
        vm.expectRevert(abi.encodeWithSelector(IBlocklist.NotBlocked.selector, CUSTOMER));
        blocklist.unblockAccount(CUSTOMER);
        vm.stopPrank();
        assertFalse(registry.isHolder(CUSTOMER));
    }

    function testUnblockDoesNotReinstateSuspendedAccount() public {
        vm.startPrank(VASP_A_ADMIN);
        registry.registerAccount(CUSTOMER, AccountKind.CUSTOMER, 0);
        registry.suspendAccount(CUSTOMER, bytes32(0));
        vm.stopPrank();
        uint64 version = registry.version();
        blocklist.blockAccount(CUSTOMER, bytes32(0));
        blocklist.unblockAccount(CUSTOMER);
        assertEq(registry.version(), version);
        assertEq(uint8(registry.getAccount(CUSTOMER).status), uint8(AccountStatus.SUSPENDED));
        assertFalse(registry.isHolder(CUSTOMER));
    }

    function testImplementationCannotBeInitialized() public {
        KycRegistry implementation = new KycRegistry(address(0));
        vm.expectRevert(IKycRegistry.AlreadyInitialized.selector);
        implementation.initialize(address(this));
    }

    function testEnforcementCanOnlyBeEnabledOnce() public {
        uint64 previousVersion = registry.version();
        registry.enableEnforcement();
        assertTrue(registry.enforcementEnabled());
        assertEq(registry.version(), previousVersion + 1);
        vm.expectRevert(IKycRegistry.EnforcementAlreadyEnabled.selector);
        registry.enableEnforcement();
        assertEq(registry.version(), previousVersion + 1);
    }

    function _expectTransition(AccountStatus from, AccountStatus to) private {
        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.InvalidTransition.selector, CUSTOMER, from, to));
    }

    function _createAccountWithStatus(AccountStatus status) private {
        if (status == AccountStatus.NONE) return;
        vm.prank(VASP_A_ADMIN);
        registry.registerAccount(CUSTOMER, AccountKind.CUSTOMER, 0);
        if (status == AccountStatus.SUSPENDED) {
            vm.prank(VASP_A_ADMIN);
            registry.suspendAccount(CUSTOMER, bytes32(0));
        } else if (status == AccountStatus.REVOKED) {
            vm.prank(VASP_A_ADMIN);
            registry.revokeAccount(CUSTOMER);
        }
    }
}
