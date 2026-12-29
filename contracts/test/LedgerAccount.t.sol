// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Test} from "forge-std/Test.sol";
import {KycRegistry} from "../src/KycRegistry.sol";
import {AccountKind, IKycRegistry} from "../src/interfaces/IKycRegistry.sol";
import {LedgerForwarder} from "../src/LedgerForwarder.sol";
import {LedgerToken} from "../src/LedgerToken.sol";
import {ExchangeRegistry} from "../src/ExchangeRegistry.sol";
import {CurrencyRegistry} from "../src/CurrencyRegistry.sol";
import {ExchangeExecutor} from "../src/ExchangeExecutor.sol";
import {LedgerAccount} from "../src/LedgerAccount.sol";

// Some deployed tokens return no data and require a zero allowance before a nonzero approval.
contract PlainDollar {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external {
        require(amount == 0 || allowance[msg.sender][spender] == 0);
        allowance[msg.sender][spender] = amount;
    }

    function transfer(address to, uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

contract LedgerAccountTest is Test {
    uint256 constant KEY = 123;
    address constant ADMIN = address(0xa1);
    address constant BANK = address(0xb1);
    uint256 constant TREASURY_KEY = 456;
    address inventory;
    KycRegistry registry;
    LedgerForwarder forwarder;
    ExchangeExecutor executor;
    LedgerToken yen;
    PlainDollar usd;
    address alice;
    address bob;

    function setUp() public {
        vm.warp(1000);
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 2);
        registry = KycRegistry(
            address(
                new ERC1967Proxy(
                    address(new KycRegistry(predicted)), abi.encodeCall(IKycRegistry.initialize, (address(this)))
                )
            )
        );
        forwarder = new LedgerForwarder(address(registry), address(this));
        assertEq(address(forwarder), predicted);
        CurrencyRegistry currencies = new CurrencyRegistry(registry);
        ExchangeRegistry market = new ExchangeRegistry(currencies, predicted);
        executor = new ExchangeExecutor(market, predicted);
        registry.enableLedgerAccounts(address(new LedgerAccount(executor)));
        registry.registerVasp(1, ADMIN, ADMIN, "A", "", 3);
        registry.registerVasp(2, BANK, BANK, "B", "", 1);
        vm.startPrank(ADMIN);
        alice = registry.registerLedgerAccount(vm.addr(KEY), AccountKind.CUSTOMER, 0);
        inventory = registry.registerLedgerAccount(vm.addr(TREASURY_KEY), AccountKind.VASP_TREASURY, 0);
        vm.stopPrank();
        vm.prank(BANK);
        bob = registry.registerLedgerAccount(vm.addr(KEY + 1), AccountKind.CUSTOMER, 0);
        yen = new LedgerToken("Yen", "JPY", address(registry), predicted, address(this));
        yen.addAgent(address(this));
        usd = new PlainDollar();
        currencies.setCurrency(address(yen), CurrencyRegistry.Kind.MANAGED);
        currencies.setCurrency(address(usd), CurrencyRegistry.Kind.EXTERNAL);
        usd.mint(alice, 10);
        yen.mint(alice, 500);
        yen.mint(inventory, 10000);
        forwarder.executeAll(_inventoryBatch(10000, 10));
    }

    function _inventoryBatch(uint256 yenLimit, uint256 usdLimit)
        private
        view
        returns (LedgerForwarder.ForwardRequestData[] memory calls)
    {
        ExchangeRegistry.Offer[] memory offers = new ExchangeRegistry.Offer[](2);
        offers[0] = ExchangeRegistry.Offer(address(usd), address(yen), 150, 1, 2000, true);
        offers[1] = ExchangeRegistry.Offer(address(yen), address(usd), 1, 150, 2000, true);
        calls = new LedgerForwarder.ForwardRequestData[](3);
        calls[0].to = address(yen);
        calls[0].data = abi.encodeCall(IERC20.approve, (address(executor), yenLimit));
        calls[1].to = address(usd);
        calls[1].data = abi.encodeCall(IERC20.approve, (address(executor), usdLimit));
        calls[2].to = address(executor.market());
        calls[2].data = abi.encodeCall(ExchangeRegistry.setTerms, (offers));
        for (uint256 i; i < calls.length; ++i) {
            calls[i].from = inventory;
            calls[i].deadline = 2000;
            calls[i].requestId = bytes16(uint128(2));
            calls[i].prevChainHash = forwarder.chainHashes(inventory);
            calls[i].gas = i == 2 ? 1200000 : 150000;
        }
        _signInventory(calls);
    }

    function _signInventory(LedgerForwarder.ForwardRequestData[] memory calls) private view {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(TREASURY_KEY, forwarder.hashBatch(calls, inventory));
        for (uint256 i; i < calls.length; ++i) calls[i].signature = abi.encodePacked(r, s, v);
    }

    function _treasury(address target, bytes memory data)
        private
        view
        returns (LedgerForwarder.ForwardRequestData memory req)
    {
        req = _request(target, data, forwarder.chainHashes(inventory));
        req.from = inventory;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(TREASURY_KEY, forwarder.hashRequest(req));
        req.signature = abi.encodePacked(r, s, v);
    }

    function testTreasuryRefreshAndTransferShareOneHead() public {
        assertEq(registry.accountSigner(inventory), vm.addr(TREASURY_KEY));
        assertEq(usd.allowance(inventory, address(executor)), 10);
        assertEq(usd.allowance(vm.addr(TREASURY_KEY), address(executor)), 0);
        LedgerForwarder.ForwardRequestData memory stale =
            _treasury(address(yen), abi.encodeCall(yen.transfer, (alice, 50)));
        LedgerForwarder.ForwardRequestData[] memory calls = _inventoryBatch(2000, 20);
        forwarder.executeAll(calls);
        assertEq(forwarder.chainHashes(inventory), forwarder.hashBatch(calls, inventory));
        assertFalse(forwarder.verify(stale));
        assertEq(usd.allowance(inventory, address(executor)), 20);
        forwarder.execute(_treasury(address(yen), stale.data));
        assertEq(yen.balanceOf(alice), 550);
        assertEq(forwarder.chainHashes(alice), bytes32(0));
        forwarder.executeAll(_inventoryBatch(0, 0));
        assertEq(usd.allowance(inventory, address(executor)), 0);
    }

    function testTreasuryCannotApproveAloneExchangeOrPayAnotherVasp() public {
        LedgerForwarder.ForwardRequestData memory req = _treasury(address(yen), abi.encodeCall(yen.transfer, (bob, 1)));
        vm.expectRevert(LedgerAccount.InvalidOperation.selector);
        forwarder.execute(req);
        req = _treasury(address(yen), abi.encodeCall(yen.approve, (address(executor), 5)));
        vm.expectRevert(LedgerAccount.InvalidOperation.selector);
        forwarder.execute(req);
        req = _treasury(address(executor), abi.encodeCall(executor.exchange, (_order(), "")));
        vm.expectRevert(LedgerAccount.InvalidOperation.selector);
        forwarder.execute(req);
        vm.expectRevert(LedgerAccount.Unauthorized.selector);
        vm.prank(vm.addr(TREASURY_KEY));
        LedgerAccount(inventory).configureInventory(address(yen), "", false);
    }

    function testRevokedExchangePermissionRollsBackInventoryChanges() public {
        bytes32 head = forwarder.chainHashes(inventory);
        LedgerForwarder.ForwardRequestData[] memory calls = _inventoryBatch(1, 2);
        registry.setVaspPermissions(1, 1);
        vm.expectRevert(abi.encodeWithSelector(ExchangeRegistry.InvalidInventory.selector, inventory));
        forwarder.executeAll(calls);
        assertEq(usd.allowance(inventory, address(executor)), 10);
        assertEq(yen.allowance(inventory, address(executor)), 10000);
        assertEq(forwarder.chainHashes(inventory), head);
    }

    function testInventoryBatchRejectsWrongSpenderOrMissingTermsAndRollsBack() public {
        bytes32 head = forwarder.chainHashes(inventory);
        LedgerForwarder.ForwardRequestData[] memory calls = _inventoryBatch(1, 2);
        calls[1].data = abi.encodeCall(IERC20.approve, (bob, 2));
        _signInventory(calls);
        vm.expectRevert(LedgerAccount.InvalidOperation.selector);
        forwarder.executeAll(calls);
        assertEq(yen.allowance(inventory, address(executor)), 10000);
        calls = _inventoryBatch(1, 2);
        calls[2].data = calls[1].data;
        _signInventory(calls);
        vm.expectRevert(LedgerAccount.InvalidOperation.selector);
        forwarder.executeAll(calls);
        assertEq(usd.allowance(inventory, address(executor)), 10);
        assertEq(forwarder.chainHashes(inventory), head);
        calls[2].from = alice;
        _signInventory(calls);
        vm.expectRevert(LedgerForwarder.InvalidRequest.selector);
        forwarder.executeAll(calls);
    }

    function _request(address target, bytes memory data, bytes32 prev)
        private
        view
        returns (LedgerForwarder.ForwardRequestData memory r)
    {
        r = LedgerForwarder.ForwardRequestData(
            alice,
            target,
            0,
            target == address(0) ? 0 : (target == address(yen) ? 200000 : 850000),
            prev,
            bytes16(uint128(1)),
            2000,
            data,
            ""
        );
        (uint8 v, bytes32 s1, bytes32 s2) = vm.sign(KEY, forwarder.hashRequest(r));
        r.signature = abi.encodePacked(s1, s2, v);
    }

    function _order() private view returns (ExchangeExecutor.Order memory) {
        return ExchangeExecutor.Order(
            1, inventory, alice, alice, address(usd), address(yen), true, 300, 5, 1800, bytes32(uint256(1))
        );
    }

    function _swap(ExchangeExecutor.Order memory o, bytes32 prev)
        private
        view
        returns (LedgerForwarder.ForwardRequestData memory)
    {
        return _request(
            address(executor),
            o.recipient == o.payer
                ? abi.encodeCall(executor.exchange, (o, ""))
                : abi.encodeCall(executor.exchangeTransfer, (o, "")),
            prev
        );
    }

    function testOneHeadAcrossTransferAndBothSwapDirections() public {
        assertEq(registry.accountSigner(alice), vm.addr(KEY));
        assertFalse(registry.isHolder(vm.addr(KEY)));
        assertTrue(registry.isHolder(alice));
        _transferThenSwap();
        ExchangeExecutor.Order memory o = _order();
        (o.tokenIn, o.tokenOut) = (o.tokenOut, o.tokenIn);
        o.amount = 1;
        o.limit = 200;
        o.recipient = bob;
        LedgerForwarder.ForwardRequestData memory last = _swap(o, forwarder.chainHashes(alice));
        forwarder.execute(last);
        assertEq(usd.balanceOf(bob), 1);
        assertEq(yen.allowance(alice, address(executor)), 0);
        assertEq(forwarder.chainHashes(alice), forwarder.hashRequest(last));
        assertEq(forwarder.chainHashes(bob), bytes32(0));
        assertEq(forwarder.chainHashes(vm.addr(KEY)), bytes32(0));
    }

    function _transferThenSwap() private {
        LedgerForwarder.ForwardRequestData memory first =
            _request(address(yen), abi.encodeCall(yen.transfer, (bob, 100)), 0);
        bytes32 h = forwarder.hashRequest(first);
        LedgerForwarder.ForwardRequestData memory second = _swap(_order(), h);
        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.InvalidChainHash.selector, bytes32(0), h));
        forwarder.execute(second);
        forwarder.execute(first);
        assertEq(yen.balanceOf(bob), 100);
        assertTrue(forwarder.verify(second));
        forwarder.execute(second);
        assertEq(usd.balanceOf(alice), 8);
        assertEq(usd.allowance(alice, address(executor)), 0);
        assertEq(yen.balanceOf(alice), 700);
        assertEq(forwarder.chainHashes(alice), forwarder.hashRequest(second));
        assertFalse(forwarder.verify(second));
    }

    function testPayoutFailureRollsBackThenCancellationInvalidatesOrder() public {
        ExchangeExecutor.Order memory o = _order();
        LedgerForwarder.ForwardRequestData memory request = _swap(o, 0);
        forwarder.executeAll(_inventoryBatch(0, 10));
        vm.expectRevert();
        forwarder.execute(request);
        assertEq(usd.balanceOf(alice), 10);
        assertEq(usd.balanceOf(inventory), 0);
        assertEq(usd.allowance(alice, address(executor)), 0);
        assertEq(forwarder.chainHashes(alice), bytes32(0));
        assertFalse(executor.executed(executor.hashOrder(o)));
        assertTrue(forwarder.verify(request));
        forwarder.execute(_request(address(0), "", 0));
        assertFalse(forwarder.verify(request));
    }

    function testNoDirectSpendNoStandaloneApprovalNoOtherSigner() public {
        bytes memory data = abi.encodeCall(yen.transfer, (bob, 10));
        vm.expectRevert(LedgerAccount.Unauthorized.selector);
        vm.prank(vm.addr(KEY));
        LedgerAccount(alice).spend(address(yen), data);
        vm.expectRevert(LedgerAccount.Unauthorized.selector);
        LedgerAccount(alice).spend(address(yen), data);
        LedgerForwarder.ForwardRequestData memory request = _request(address(yen), data, 0);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(KEY + 1, forwarder.hashRequest(request));
        request.signature = abi.encodePacked(r, s, v);
        vm.expectRevert(LedgerForwarder.InvalidSignature.selector);
        forwarder.execute(request);
        request = _request(address(yen), abi.encodeCall(IERC20.approve, (address(this), 1)), 0);
        vm.expectRevert(LedgerAccount.InvalidOperation.selector);
        forwarder.execute(request);
        assertEq(yen.allowance(alice, address(this)), 0);
        assertEq(forwarder.chainHashes(alice), bytes32(0));
    }

    function testRejectsBatchAndExternalStandaloneTransfer() public {
        bytes memory data = abi.encodeCall(IERC20.transfer, (bob, 1));
        LedgerForwarder.ForwardRequestData memory externalTransfer = _request(address(usd), data, 0);
        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.UntrustedTarget.selector, address(usd)));
        forwarder.execute(externalTransfer);
        LedgerForwarder.ForwardRequestData[] memory calls = new LedgerForwarder.ForwardRequestData[](2);
        calls[0] = _request(address(yen), data, 0);
        calls[1] = _request(address(yen), data, 0);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(KEY, forwarder.hashBatch(calls, alice));
        calls[0].signature = abi.encodePacked(r, s, v);
        calls[1].signature = calls[0].signature;
        vm.expectRevert(LedgerForwarder.InvalidRequest.selector);
        forwarder.executeAll(calls);
        assertEq(usd.balanceOf(bob), 0);
        assertEq(yen.balanceOf(bob), 0);
        assertEq(forwarder.chainHashes(alice), bytes32(0));
    }

    function testRegistrationAndBlocklistApplyToAccount() public {
        forwarder.execute(_request(address(0), "", 0));
        bytes32 head = forwarder.chainHashes(alice);
        vm.startPrank(ADMIN);
        vm.expectRevert(IKycRegistry.InvalidLedgerAccount.selector);
        registry.registerAccount(vm.addr(KEY), AccountKind.CUSTOMER, 0);
        vm.expectRevert(IKycRegistry.InvalidLedgerAccount.selector);
        registry.registerAccount(vm.addr(TREASURY_KEY), AccountKind.VASP_TREASURY, 0);
        assertNotEq(registry.registerLedgerAccount(vm.addr(KEY), AccountKind.VASP_TREASURY, 0), alice);
        registry.revokeAccount(alice);
        vm.expectRevert(IKycRegistry.InvalidLedgerAccount.selector);
        registry.registerAccount(alice, AccountKind.VASP_TREASURY, 0);
        assertEq(registry.registerLedgerAccount(vm.addr(KEY), AccountKind.CUSTOMER, 0), alice);
        vm.stopPrank();
        assertNotEq(head, bytes32(0));
        assertEq(forwarder.chainHashes(alice), head);
        registry.blocklist().blockAccount(alice, 0);
        LedgerForwarder.ForwardRequestData memory request = _swap(_order(), head);
        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.SignerNotAllowed.selector, alice));
        forwarder.execute(request);
        assertEq(forwarder.chainHashes(alice), head);
    }
}
