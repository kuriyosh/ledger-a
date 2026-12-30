// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Context} from "@openzeppelin/contracts/utils/Context.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {Test} from "forge-std/Test.sol";

import {ContractRegistry} from "../src/ContractRegistry.sol";
import {IAmlChecker} from "../src/interfaces/IAmlChecker.sol";
import {KycRegistry} from "../src/KycRegistry.sol";
import {LedgerForwarder} from "../src/LedgerForwarder.sol";
import {AccountKind, IKycRegistry, VaspStatus} from "../src/interfaces/IKycRegistry.sol";

contract ForwardedToken is ERC20, ERC2771Context {
    address public lastSender;

    error TargetRejected(uint256 code);

    constructor(address forwarder) ERC20("Forwarded Token", "FWD") ERC2771Context(forwarder) {}

    function record() external {
        lastSender = _msgSender();
    }

    function fail() external pure {
        revert TargetRejected(42);
    }

    function _msgSender() internal view override(Context, ERC2771Context) returns (address) {
        return ERC2771Context._msgSender();
    }

    function _msgData() internal view override(Context, ERC2771Context) returns (bytes calldata) {
        return ERC2771Context._msgData();
    }

    function _contextSuffixLength() internal view override(Context, ERC2771Context) returns (uint256) {
        return ERC2771Context._contextSuffixLength();
    }
}

contract RejectChecker is IAmlChecker {
    function check(address, address, bytes calldata) external pure returns (bool) {
        return false;
    }
}

contract LedgerForwarderTest is Test, IAmlChecker {
    ContractRegistry private targets;
    uint256 private constant SIGNER_KEY = 3;
    address private constant VASP_ADMIN = address(0xA1);
    address private constant SPENDER = address(0xB2);

    KycRegistry private registry;
    LedgerForwarder private forwarder;
    ForwardedToken private token;
    address private signer;

    function setUp() public {
        vm.warp(1000);
        signer = vm.addr(SIGNER_KEY);
        KycRegistry implementation = new KycRegistry(address(0));
        registry = KycRegistry(
            address(new ERC1967Proxy(address(implementation), abi.encodeCall(IKycRegistry.initialize, (address(this)))))
        );
        registry.registerVasp(1, VASP_ADMIN, VASP_ADMIN, "VASP A", "", 1);
        vm.prank(VASP_ADMIN);
        registry.registerAccount(signer, AccountKind.CUSTOMER, 0);
        targets = new ContractRegistry(registry);
        forwarder = new LedgerForwarder(targets, address(this));
        token = new ForwardedToken(address(forwarder));
        targets.setContract(address(token), ContractRegistry.Kind.APPLICATION, this, true);
    }

    function check(address from, address, bytes calldata data) external view returns (bool) {
        return from == signer && data.length >= 4;
    }

    function testConsortiumControlsRegistrationAndSuspension() public {
        address target = address(token);
        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.NotConsortium.selector, signer));
        vm.prank(signer);
        targets.setContract(target, ContractRegistry.Kind.APPLICATION, this, false);
        vm.expectPartialRevert(ContractRegistry.InvalidChecker.selector);
        targets.setContract(target, ContractRegistry.Kind.APPLICATION, IAmlChecker(signer), true);
        vm.expectPartialRevert(ContractRegistry.InvalidContract.selector);
        targets.setContract(signer, ContractRegistry.Kind.APPLICATION, this, true);
        vm.expectPartialRevert(ContractRegistry.InvalidContract.selector);
        targets.setContract(target, ContractRegistry.Kind.NONE, this, true);

        LedgerForwarder.ForwardRequestData memory request =
            _request(SIGNER_KEY, abi.encodeCall(ForwardedToken.record, ()), 0, 2000);
        targets.setContract(target, ContractRegistry.Kind.APPLICATION, this, false);
        assertFalse(forwarder.verify(request));
        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.UntrustedTarget.selector, target));
        forwarder.execute(request);
        assertEq(forwarder.chainHashes(signer), bytes32(0));
        assertEq(token.lastSender(), address(0));
    }

    function testExecutionUsesLatestCheckerEvenAfterSignature() public {
        LedgerForwarder.ForwardRequestData memory request =
            _request(SIGNER_KEY, abi.encodeCall(ForwardedToken.record, ()), 0, 2000);
        assertTrue(forwarder.verify(request));
        RejectChecker reject = new RejectChecker();
        targets.setContract(address(token), ContractRegistry.Kind.APPLICATION, reject, true);
        assertFalse(forwarder.verify(request));
        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.AmlCheckFailed.selector, address(token), reject));
        forwarder.execute(request);
        assertEq(token.lastSender(), address(0));
        targets.setContract(address(token), ContractRegistry.Kind.APPLICATION, this, true);
        forwarder.execute(request);
        assertEq(token.lastSender(), signer);
    }

    function testCheckerFailureRejectsAndPreservesHash() public {
        LedgerForwarder.ForwardRequestData memory request =
            _request(SIGNER_KEY, abi.encodeCall(ForwardedToken.record, ()), 0, 2000);
        bytes memory call = abi.encodeCall(IAmlChecker.check, (signer, address(token), request.data));
        bytes memory failure =
            abi.encodeWithSelector(LedgerForwarder.AmlCheckFailed.selector, address(token), address(this));
        vm.mockCallRevert(address(this), call, hex"1234");
        assertFalse(forwarder.verify(request));
        vm.expectRevert(failure);
        forwarder.execute(request);
        vm.mockCall(address(this), call, abi.encode(uint256(2)));
        assertFalse(forwarder.verify(request));
        vm.expectRevert(failure);
        forwarder.execute(request);
        assertEq(forwarder.chainHashes(signer), bytes32(0));
        assertEq(token.lastSender(), address(0));
    }

    function testUsesTheSignerAsSenderAndAdvancesChainHash() public {
        LedgerForwarder.ForwardRequestData memory request =
            _request(SIGNER_KEY, abi.encodeCall(ForwardedToken.record, ()), 0, uint48(block.timestamp));
        assertTrue(forwarder.verify(request));
        vm.expectEmit(address(forwarder));
        emit LedgerForwarder.AmlCheckPassed(request.requestId, address(token), address(this));
        forwarder.execute(request);
        assertEq(token.lastSender(), signer);
        assertEq(forwarder.chainHashes(signer), forwarder.hashRequest(request));
        assertFalse(forwarder.verify(request));
    }

    function testReportsTargetRevertAndRetainsChainHash() public {
        LedgerForwarder.ForwardRequestData memory request =
            _request(SIGNER_KEY, abi.encodeCall(ForwardedToken.fail, ()), 0, uint48(block.timestamp + 100));
        vm.expectRevert(abi.encodeWithSelector(ForwardedToken.TargetRejected.selector, 42));
        forwarder.execute(request);
        assertEq(forwarder.chainHashes(signer), bytes32(0));
    }

    function testExecuteAllRevertsEarlierWritesAndHashes() public {
        uint48 deadline = uint48(block.timestamp + 100);
        LedgerForwarder.ForwardRequestData[] memory requests = new LedgerForwarder.ForwardRequestData[](2);
        requests[0] = _request(SIGNER_KEY, abi.encodeCall(ERC20.approve, (SPENDER, 10)), 0, deadline);
        requests[1] = _request(SIGNER_KEY, abi.encodeCall(ForwardedToken.fail, ()), 0, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_KEY, forwarder.hashBatch(requests, signer));
        requests[0].signature = abi.encodePacked(r, s, v);
        requests[1].signature = requests[0].signature;
        vm.expectRevert(LedgerForwarder.InvalidSignature.selector);
        forwarder.execute(requests[0]);

        vm.expectRevert(abi.encodeWithSelector(ForwardedToken.TargetRejected.selector, 42));
        forwarder.executeAll(requests);
        assertEq(token.allowance(signer, SPENDER), 0);
        assertEq(forwarder.chainHashes(signer), bytes32(0));
    }

    function testRejectsTamperingWrongPredecessorAndExpiry() public {
        bytes memory data = abi.encodeCall(ForwardedToken.record, ());
        uint48 deadline = uint48(block.timestamp + 100);
        LedgerForwarder.ForwardRequestData memory mismatched = _request(SIGNER_KEY, data, 1, deadline);
        vm.expectPartialRevert(LedgerForwarder.InvalidChainHash.selector);
        forwarder.execute(mismatched);

        LedgerForwarder.ForwardRequestData memory valid = _request(SIGNER_KEY, data, 0, deadline);
        bytes memory original = valid.data;
        valid.data = abi.encodeCall(ERC20.approve, (SPENDER, 1));
        vm.expectPartialRevert(LedgerForwarder.InvalidSignature.selector);
        forwarder.execute(valid);

        valid.data = original;
        valid.to = address(registry);
        targets.setContract(valid.to, ContractRegistry.Kind.APPLICATION, this, true);
        valid = _signed(SIGNER_KEY, valid);
        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.UntrustedTarget.selector, address(registry)));
        forwarder.execute(valid);

        valid.to = address(token);
        vm.warp(deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.ExpiredRequest.selector, deadline));
        forwarder.execute(valid);
        assertEq(forwarder.chainHashes(signer), bytes32(0));
    }

    function testFuzzKycGuardAppliesToAllExecutionEntries(uint8 rawCondition) public {
        uint256 condition = bound(rawCondition, 0, 4);
        uint256 key = SIGNER_KEY;
        if (condition == 0) {
            key = 4;
        } else if (condition == 1) {
            vm.prank(VASP_ADMIN);
            registry.suspendAccount(signer, bytes32(0));
        } else if (condition == 2) {
            registry.blocklist().blockAccount(signer, bytes32(0));
        } else if (condition == 3) {
            uint64 expiry = uint64(block.timestamp);
            vm.prank(VASP_ADMIN);
            registry.renewAccount(signer, expiry);
            vm.warp(expiry + 1);
        } else {
            registry.setVaspStatus(1, VaspStatus.SUSPENDED);
        }

        LedgerForwarder.ForwardRequestData memory request =
            _request(key, abi.encodeCall(ERC20.approve, (SPENDER, 10)), 0, uint48(block.timestamp + 100));
        bytes memory expected = abi.encodeWithSelector(LedgerForwarder.SignerNotAllowed.selector, request.from);
        assertFalse(forwarder.verify(request));
        vm.expectRevert(expected);
        forwarder.execute(request);
        assertEq(forwarder.chainHashes(request.from), bytes32(0));
        assertEq(token.allowance(request.from, SPENDER), 0);
    }

    function testUnblockingAllowsTheOriginalApproval() public {
        LedgerForwarder.ForwardRequestData memory approval =
            _request(SIGNER_KEY, abi.encodeCall(ERC20.approve, (SPENDER, 15)), 0, uint48(block.timestamp + 100));
        registry.blocklist().blockAccount(signer, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.SignerNotAllowed.selector, signer));
        forwarder.execute(approval);
        assertEq(forwarder.chainHashes(signer), bytes32(0));

        registry.blocklist().unblockAccount(signer);
        forwarder.execute(approval);
        assertEq(token.allowance(signer, SPENDER), 15);
        assertEq(forwarder.chainHashes(signer), forwarder.hashRequest(approval));
    }

    function testRejectsNonzeroRequestValue() public {
        LedgerForwarder.ForwardRequestData memory request =
            _request(SIGNER_KEY, abi.encodeCall(ForwardedToken.record, ()), 0, uint48(block.timestamp + 100));
        request.value = 1;
        bytes memory expected = abi.encodeWithSelector(LedgerForwarder.InvalidRequest.selector);
        vm.expectRevert(expected);
        forwarder.execute(request);
    }

    function testOnlyGatewayCanSubmit() public {
        LedgerForwarder.ForwardRequestData memory request =
            _request(SIGNER_KEY, abi.encodeCall(ForwardedToken.record, ()), 0, uint48(block.timestamp));
        vm.prank(SPENDER);
        vm.expectRevert(LedgerForwarder.UnauthorizedGateway.selector);
        forwarder.execute(request);
        assertEq(forwarder.chainHashes(signer), bytes32(0));
    }

    function testAcceptsTypeScriptVector() public {
        string memory json = vm.readFile("../packages/shared/test/vectors/forward-request.json");
        vm.chainId(vm.parseJsonUint(json, ".domain.chainId"));
        address verifier = vm.parseJsonAddress(json, ".domain.verifyingContract");
        vm.etch(verifier, address(forwarder).code);
        forwarder = LedgerForwarder(verifier);

        address target = vm.parseJsonAddress(json, ".message.to");
        vm.etch(target, address(new ForwardedToken(verifier)).code);
        targets.setContract(target, ContractRegistry.Kind.APPLICATION, this, true);
        LedgerForwarder.ForwardRequestData memory request = LedgerForwarder.ForwardRequestData({
            from: vm.parseJsonAddress(json, ".message.from"),
            to: target,
            requestId: bytes16(vm.parseJsonBytes(json, ".message.requestId")),
            prevChainHash: vm.parseJsonBytes32(json, ".message.prevChainHash"),
            value: vm.parseUint(vm.parseJsonString(json, ".message.value")),
            gas: vm.parseUint(vm.parseJsonString(json, ".message.gas")),
            deadline: uint48(vm.parseJsonUint(json, ".message.deadline")),
            data: vm.parseJsonBytes(json, ".message.data"),
            signature: vm.parseJsonBytes(json, ".signature")
        });
        assertEq(forwarder.hashRequest(request), vm.parseJsonBytes32(json, ".hash"));
        assertTrue(forwarder.verify(request));
        forwarder.execute(request);
        assertEq(ForwardedToken(target).lastSender(), request.from);
    }

    function testPreSignedCrossTargetSequenceAndSuspendedCancellation() public {
        uint48 deadline = uint48(block.timestamp + 100);
        bytes memory data = abi.encodeCall(ForwardedToken.record, ());
        LedgerForwarder.ForwardRequestData memory first = _request(SIGNER_KEY, data, 0, deadline);
        LedgerForwarder.ForwardRequestData memory second =
            _request(SIGNER_KEY, data, uint256(forwarder.hashRequest(first)), deadline);
        second.to = address(new ForwardedToken(address(forwarder)));
        second.requestId = bytes16(uint128(2));
        second = _signed(SIGNER_KEY, second);
        vm.expectPartialRevert(LedgerForwarder.InvalidChainHash.selector);
        forwarder.execute(second);
        forwarder.execute(first);
        assertFalse(forwarder.verify(second));
        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.UntrustedTarget.selector, second.to));
        forwarder.execute(second);
        targets.setContract(second.to, ContractRegistry.Kind.APPLICATION, this, true);
        assertTrue(forwarder.verify(second));
        uint256 snap = vm.snapshotState();
        forwarder.execute(second);
        assertEq(forwarder.chainHashes(signer), forwarder.hashRequest(second));
        assertTrue(vm.revertToState(snap));
        vm.prank(VASP_ADMIN);
        registry.suspendAccount(signer, bytes32(0));
        LedgerForwarder.ForwardRequestData memory cancel =
            _request(SIGNER_KEY, "", uint256(forwarder.hashRequest(first)), deadline);
        cancel.requestId = bytes16(uint128(3));
        cancel.to = address(0);
        cancel.gas = 0;
        cancel = _signed(SIGNER_KEY, cancel);
        assertTrue(forwarder.verify(cancel));
        forwarder.execute(cancel);
        assertEq(forwarder.chainHashes(signer), forwarder.hashRequest(cancel));
        vm.prank(VASP_ADMIN);
        registry.reinstateAccount(signer);
        assertFalse(forwarder.verify(second));
        assertFalse(forwarder.verify(cancel));
        vm.expectPartialRevert(LedgerForwarder.InvalidChainHash.selector);
        forwarder.execute(second);
    }

    function _request(uint256 key, bytes memory data, uint256 previous, uint48 deadline)
        private
        view
        returns (LedgerForwarder.ForwardRequestData memory)
    {
        return _signed(
            key,
            LedgerForwarder.ForwardRequestData(
                vm.addr(key), address(token), 0, 100000, bytes32(previous), bytes16(uint128(1)), deadline, data, ""
            )
        );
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
