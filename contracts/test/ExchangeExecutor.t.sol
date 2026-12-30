// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Test} from "forge-std/Test.sol";
import {KycRegistry} from "../src/KycRegistry.sol";
import {LedgerForwarder} from "../src/LedgerForwarder.sol";
import {LedgerToken} from "../src/LedgerToken.sol";
import {AccountKind, IKycRegistry, VaspStatus} from "../src/interfaces/IKycRegistry.sol";
import {ContractRegistry} from "../src/ContractRegistry.sol";
import {TokenAmlChecker} from "../src/TokenAmlChecker.sol";
import {ExchangeAmlChecker} from "../src/ExchangeAmlChecker.sol";
import {RegistryAmlChecker} from "../src/RegistryAmlChecker.sol";
import {ExchangeRegistry} from "../src/ExchangeRegistry.sol";
import {ExchangeExecutor} from "../src/ExchangeExecutor.sol";
import {IAmlChecker} from "../src/interfaces/IAmlChecker.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

contract ExchangeExecutorTest is Test {
    KycRegistry registry;
    LedgerForwarder forwarder;
    LedgerToken yen;
    LedgerToken usd;
    ExchangeRegistry market;
    ExchangeExecutor executor;
    ContractRegistry targets;
    TokenAmlChecker tokenChecker;
    MockUSDC usdc;
    address constant ADMIN = address(0xA1);
    address constant BANK = address(0xB1);
    address constant DEALER = address(0xC1);
    uint256 constant INVENTORY_KEY = 5;
    address immutable INVENTORY = vm.addr(INVENTORY_KEY);
    address constant RECIPIENT = address(0xE1);
    uint256 constant CUSTOMER_KEY = 3;
    uint256 constant TR_KEY = 4;
    address customer;

    function setUp() public {
        vm.warp(1000);
        customer = vm.addr(CUSTOMER_KEY);
        registry = KycRegistry(
            address(
                new ERC1967Proxy(
                    address(new KycRegistry(address(0))), abi.encodeCall(IKycRegistry.initialize, (address(this)))
                )
            )
        );
        registry.registerVasp(1, ADMIN, ADMIN, "A", "", 1);
        registry.registerVasp(2, BANK, vm.addr(TR_KEY), "B", "", 1);
        registry.registerVasp(3, DEALER, DEALER, "C", "", 2);
        vm.prank(ADMIN);
        registry.registerAccount(customer, AccountKind.CUSTOMER, 0);
        vm.prank(BANK);
        registry.registerAccount(RECIPIENT, AccountKind.CUSTOMER, 0);
        vm.prank(DEALER);
        registry.registerAccount(INVENTORY, AccountKind.VASP_TREASURY, 0);
        targets = new ContractRegistry(registry);
        forwarder = new LedgerForwarder(targets, address(this));
        address expectedExecutor = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        market = new ExchangeRegistry(targets, address(forwarder), expectedExecutor);
        executor = new ExchangeExecutor(market, address(forwarder));
        assertEq(address(executor), expectedExecutor);
        tokenChecker = new TokenAmlChecker(registry, address(executor));
        targets.setContract(
            address(executor), ContractRegistry.Kind.APPLICATION, new ExchangeAmlChecker(registry), true
        );
        targets.setContract(
            address(market), ContractRegistry.Kind.APPLICATION, new RegistryAmlChecker(registry, address(market)), true
        );
        yen = _token("JPYLA");
        usd = _token("USDLA");
        usdc = new MockUSDC(address(this), address(forwarder));
        targets.setContract(address(usdc), ContractRegistry.Kind.EXTERNAL_CURRENCY, tokenChecker, true);
        yen.mint(customer, 32000);
        usd.mint(INVENTORY, 500);
        usdc.mint(customer, 32000);
        _approveInventory(300);
        _publish(address(yen), 1, 160);
        _publish(address(usdc), 1, 160);
    }

    function _token(string memory name) private returns (LedgerToken t) {
        t = new LedgerToken(name, name, address(registry), address(forwarder), address(this));
        t.addAgent(address(this));
        targets.setContract(address(t), ContractRegistry.Kind.MANAGED_CURRENCY, tokenChecker, true);
    }

    function _inventoryRequest(address to, bytes memory data)
        private
        view
        returns (LedgerForwarder.ForwardRequestData memory request)
    {
        request = _request(INVENTORY, to, data);
        request.signature = _sign(INVENTORY_KEY, forwarder.hashRequest(request));
    }

    function _approveInventory(uint256 amount) private {
        forwarder.execute(_inventoryRequest(address(usd), abi.encodeCall(IERC20.approve, (address(executor), amount))));
    }

    function _offers(address input, uint256 numerator, uint256 denominator)
        private
        view
        returns (ExchangeRegistry.Offer[] memory offers)
    {
        offers = new ExchangeRegistry.Offer[](1);
        offers[0] = ExchangeRegistry.Offer(input, address(usd), numerator, denominator, 2000, true);
    }

    function _publish(address input, uint256 numerator, uint256 denominator) private {
        bytes memory data = abi.encodeCall(ExchangeRegistry.setTerms, (_offers(input, numerator, denominator)));
        forwarder.execute(_inventoryRequest(address(market), data));
    }

    function _order() private view returns (ExchangeExecutor.Order memory) {
        return ExchangeExecutor.Order(
            3, INVENTORY, customer, customer, address(yen), address(usd), false, 16000, 100, 1800, bytes32(uint256(7))
        );
    }

    function _sign(uint256 key, bytes32 digest) private pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _request(address signer, address to, bytes memory data)
        private
        view
        returns (LedgerForwarder.ForwardRequestData memory)
    {
        return LedgerForwarder.ForwardRequestData(
            signer, to, 0, 900000, forwarder.chainHashes(signer), bytes16(uint128(1)), 3000, data, ""
        );
    }

    function _batch(ExchangeExecutor.Order memory order)
        private
        view
        returns (LedgerForwarder.ForwardRequestData[] memory calls)
    {
        calls = new LedgerForwarder.ForwardRequestData[](3);
        calls[0] = _request(
            customer,
            address(yen),
            abi.encodeCall(IERC20.approve, (address(executor), order.exactOutput ? order.limit : order.amount))
        );
        calls[1] = _request(
            customer,
            address(executor),
            order.recipient == customer
                ? abi.encodeCall(ExchangeExecutor.exchange, (order, ""))
                : abi.encodeCall(ExchangeExecutor.exchangeTransfer, (order, ""))
        );
        calls[2] = _request(customer, address(yen), abi.encodeCall(IERC20.approve, (address(executor), 0)));
        bytes memory signature = _sign(CUSTOMER_KEY, forwarder.hashBatch(calls, customer));
        for (uint256 i; i < 3; ++i) calls[i].signature = signature;
    }

    function testSeparationAndSuspension() public {
        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.MissingPermission.selector, 3));
        vm.prank(DEALER);
        registry.registerAccount(address(55), AccountKind.CUSTOMER, 0);
        vm.expectRevert(abi.encodeWithSelector(IKycRegistry.NotConsortium.selector, ADMIN));
        vm.prank(ADMIN);
        registry.setVaspPermissions(1, 3);
        registry.setVaspPermissions(1, 2);
        assertFalse(registry.isActive(customer));
        registry.setVaspPermissions(3, 1);
        vm.expectRevert(abi.encodeWithSelector(ExchangeRegistry.InvalidInventory.selector, INVENTORY));
        market.quote(3, address(yen), address(usd), false, 16000);
        registry.setVaspPermissions(3, 3);
        registry.setVaspStatus(3, VaspStatus.SUSPENDED);
        vm.expectRevert(abi.encodeWithSelector(ExchangeRegistry.InvalidInventory.selector, INVENTORY));
        market.quote(3, address(yen), address(usd), false, 16000);
    }

    function testCurrencyAndDirection() public {
        vm.expectRevert(ExchangeRegistry.Unavailable.selector);
        market.quote(3, address(usd), address(yen), true, 1);
        vm.expectRevert(abi.encodeWithSelector(ContractRegistry.InvalidCurrency.selector, address(market)));
        targets.requirePair(address(yen), address(market));
        targets.setContract(address(yen), ContractRegistry.Kind.MANAGED_CURRENCY, tokenChecker, false);
        vm.expectRevert(abi.encodeWithSelector(ContractRegistry.InvalidCurrency.selector, address(yen)));
        market.quote(3, address(yen), address(usd), true, 1);
    }

    function testFuzzRounding(uint96 value) public {
        uint256 amount = uint256(value) + 3;
        _publish(address(yen), 2, 3);
        (, uint256 cost,) = market.quote(3, address(yen), address(usd), true, amount);
        (,, uint256 received) = market.quote(3, address(yen), address(usd), false, amount);
        assertEq(received, amount * 2 / 3);
        assertEq(cost, (amount * 3 + 1) / 2);
    }

    function testExchangeChecksInventoryAndRecipientOnlyOnce() public {
        ExchangeExecutor.Order memory o = _order();
        o.recipient = RECIPIENT;
        LedgerForwarder.ForwardRequestData[] memory calls = _batch(o);
        // 支払人は払出承認・交換・承認解除の各操作で 1 回ずつ検査する。
        vm.expectCall(address(registry), abi.encodeCall(IKycRegistry.isHolder, (customer)), 3);
        vm.expectCall(address(registry), abi.encodeCall(IKycRegistry.isHolder, (INVENTORY)), 1);
        vm.expectCall(address(registry), abi.encodeCall(IKycRegistry.isHolder, (RECIPIENT)), 1);
        forwarder.executeAll(calls);
        assertEq(usd.balanceOf(RECIPIENT), 100);
    }

    function testSelfExchangeChecksCustomerOncePerOperation() public {
        LedgerForwarder.ForwardRequestData[] memory calls = _batch(_order());
        vm.expectCall(address(registry), abi.encodeCall(IKycRegistry.isHolder, (customer)), 3);
        forwarder.executeAll(calls);
        assertEq(usd.balanceOf(customer), 100);
    }

    function testDirectTermsRequireDealerInventory() public {
        ExchangeRegistry.Offer[] memory offers = _offers(address(yen), 1, 150);
        vm.expectRevert(abi.encodeWithSelector(ExchangeRegistry.InvalidInventory.selector, customer));
        vm.prank(customer);
        market.setTerms(offers);

        vm.prank(INVENTORY);
        market.setTerms(offers);
        assertEq(market.terms(3, address(yen), address(usd)).rateDenominator, 150);
    }

    function testForwardedTermsCheckInventoryOnce() public {
        vm.expectCall(address(registry), abi.encodeCall(IKycRegistry.isHolder, (INVENTORY)), 1);
        _publish(address(yen), 1, 150);
        assertEq(market.terms(3, address(yen), address(usd)).rateDenominator, 150);
    }

    function testEligibleTreasuryIsNotACustomerRecipient() public {
        ExchangeExecutor.Order memory o = _order();
        o.recipient = INVENTORY;
        LedgerForwarder.ForwardRequestData[] memory calls = _batch(o);
        vm.expectRevert(ExchangeExecutor.InvalidRecipient.selector);
        forwarder.executeAll(calls);
    }

    function testBlockedInventoryRejectedByCheckerAndDirectQuote() public {
        LedgerForwarder.ForwardRequestData[] memory calls = _batch(_order());
        registry.blocklist().blockAccount(INVENTORY, bytes32(0));
        vm.expectPartialRevert(LedgerForwarder.AmlCheckFailed.selector);
        forwarder.executeAll(calls);
        bytes memory denied = abi.encodeWithSelector(ExchangeRegistry.InvalidInventory.selector, INVENTORY);
        vm.expectRevert(denied);
        market.quote(3, address(yen), address(usd), false, 16000);
        LedgerForwarder.ForwardRequestData memory request = _inventoryRequest(
            address(market), abi.encodeCall(ExchangeRegistry.setTerms, (_offers(address(yen), 1, 160)))
        );
        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.SignerNotAllowed.selector, INVENTORY));
        forwarder.execute(request);
    }

    function testSlippageAndOneChainStep() public {
        ExchangeExecutor.Order memory o = _order();
        LedgerForwarder.ForwardRequestData[] memory calls = _batch(o);
        _publish(address(yen), 99, 16000);
        vm.expectRevert(ExchangeExecutor.LimitExceeded.selector);
        forwarder.executeAll(calls);
        assertEq(forwarder.chainHashes(customer), 0);
        _publish(address(yen), 101, 16000);
        bytes32 inventoryHash = forwarder.chainHashes(INVENTORY);
        forwarder.executeAll(calls);
        assertEq(usd.balanceOf(customer), 101);
        assertEq(yen.balanceOf(INVENTORY), 16000);
        assertEq(usd.allowance(INVENTORY, address(executor)), 199);
        assertEq(forwarder.chainHashes(customer), forwarder.hashBatch(calls, customer));
        assertEq(forwarder.chainHashes(INVENTORY), inventoryHash);
        calls = _batch(o);
        vm.expectRevert(ExchangeExecutor.InvalidOrder.selector);
        forwarder.executeAll(calls);
    }

    function testExactOutputReleasesUnusedApproval() public {
        ExchangeExecutor.Order memory o = _order();
        o.exactOutput = true;
        o.amount = 100;
        o.limit = 16000;
        LedgerForwarder.ForwardRequestData[] memory calls = _batch(o);
        _publish(address(yen), 1, 161);
        vm.expectRevert(ExchangeExecutor.LimitExceeded.selector);
        forwarder.executeAll(calls);
        _publish(address(yen), 1, 150);
        forwarder.executeAll(calls);
        assertEq(yen.balanceOf(INVENTORY), 15000);
        assertEq(usd.balanceOf(customer), 100);
        assertEq(yen.allowance(customer, address(executor)), 0);
    }

    function testCrossVaspPayoutCannotDriftFromSignedQuote() public {
        ExchangeExecutor.Order memory o = _order();
        o.recipient = RECIPIENT;
        LedgerForwarder.ForwardRequestData[] memory calls = _batch(o);
        _publish(address(yen), 101, 16000);
        vm.expectRevert(ExchangeExecutor.LimitExceeded.selector);
        forwarder.executeAll(calls);
        assertEq(usd.balanceOf(RECIPIENT), 0);
    }

    function testAmlDenialOfBatchMiddleCallRollsBackApproval() public {
        ExchangeExecutor.Order memory o = _order();
        o.recipient = RECIPIENT;
        LedgerForwarder.ForwardRequestData[] memory calls = _batch(o);
        registry.blocklist().blockAccount(RECIPIENT, bytes32(0));
        (, IAmlChecker checker,) = targets.contracts(address(executor));
        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.AmlCheckFailed.selector, address(executor), checker));
        forwarder.executeAll(calls);
        assertEq(yen.allowance(customer, address(executor)), 0);
        assertEq(forwarder.chainHashes(customer), bytes32(0));
        assertFalse(executor.executed(executor.hashOrder(o)));
        registry.blocklist().unblockAccount(RECIPIENT);
        forwarder.executeAll(calls);
        assertEq(usd.balanceOf(RECIPIENT), 100);
    }

    function testRollbackIncludesExchangeAndAllowance() public {
        ExchangeExecutor.Order memory o = _order();
        o.recipient = RECIPIENT;
        LedgerForwarder.ForwardRequestData[] memory calls = _batch(o);
        usd.setAddressFrozen(RECIPIENT, true);
        vm.expectPartialRevert(LedgerToken.AccountFrozen.selector);
        forwarder.executeAll(calls);
        assertFalse(executor.executed(executor.hashOrder(o)));
        assertEq(yen.balanceOf(customer), 32000);
        assertEq(yen.allowance(customer, address(executor)), 0);
        assertEq(usd.allowance(INVENTORY, address(executor)), 300);
        usd.setAddressFrozen(RECIPIENT, false);
        forwarder.executeAll(calls);
        assertTrue(executor.executed(executor.hashOrder(o)));
        assertEq(usd.balanceOf(RECIPIENT), 100);
    }

    function _external(ExchangeExecutor.Order memory o)
        private
        view
        returns (LedgerForwarder.ForwardRequestData memory request)
    {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Mock USDC"),
                keccak256("2"),
                block.chainid,
                address(usdc)
            )
        );
        bytes32 message = keccak256(
            abi.encode(
                keccak256(
                    "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
                ),
                customer,
                address(executor),
                16000,
                0,
                o.deadline,
                executor.hashOrder(o)
            )
        );
        bytes memory auth = _sign(CUSTOMER_KEY, keccak256(abi.encodePacked(hex"1901", domain, message)));
        request = _request(customer, address(executor), abi.encodeCall(ExchangeExecutor.exchange, (o, auth)));
        request.signature = _sign(CUSTOMER_KEY, forwarder.hashRequest(request));
    }

    function testExternalInputMustMatchExactAmountAndRollsBackNonce() public {
        ExchangeExecutor.Order memory o = _order();
        o.tokenIn = address(usdc);
        o.exactOutput = true;
        o.amount = 100;
        o.limit = 16000;
        LedgerForwarder.ForwardRequestData memory request = _external(o);
        _publish(address(usdc), 1, 150);
        vm.expectRevert(MockUSDC.InvalidAuthorization.selector);
        forwarder.execute(request);
        _publish(address(usdc), 1, 160);
        _approveInventory(99);
        vm.expectRevert();
        forwarder.execute(request);
        assertFalse(usdc.authorizationState(customer, executor.hashOrder(o)));
        assertEq(usdc.balanceOf(customer), 32000);
        _approveInventory(100);
        forwarder.execute(request);
        assertTrue(usdc.authorizationState(customer, executor.hashOrder(o)));
        assertEq(usdc.balanceOf(INVENTORY), 16000);
        assertEq(usd.balanceOf(customer), 100);
    }

    function testRecipientAndProviderAreBoundBeforeAnyApproval() public {
        ExchangeExecutor.Order memory o = _order();
        LedgerForwarder.ForwardRequestData[] memory calls = _batch(o);
        o.recipient = RECIPIENT;
        calls[1].data = abi.encodeCall(ExchangeExecutor.exchangeTransfer, (o, ""));
        vm.expectRevert(LedgerForwarder.InvalidSignature.selector);
        forwarder.executeAll(calls);
        o.recipient = customer;
        o.inventory = RECIPIENT;
        calls = _batch(o);
        vm.expectRevert(ExchangeExecutor.InvalidOrder.selector);
        forwarder.executeAll(calls);
        assertEq(yen.allowance(customer, address(executor)), 0);
    }

    function testExternalAuthorizationCannotBeSubmittedByObserverOrReusedAfterCancellation() public {
        ExchangeExecutor.Order memory o = _order();
        o.tokenIn = address(usdc);
        bytes32 nonce = executor.hashOrder(o);
        LedgerForwarder.ForwardRequestData memory request = _external(o);
        vm.expectRevert(MockUSDC.InvalidAuthorization.selector);
        usdc.receiveWithAuthorization(
            customer, address(executor), 16000, 0, o.deadline, nonce, 27, bytes32(0), bytes32(0)
        );
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Mock USDC"),
                keccak256("2"),
                block.chainid,
                address(usdc)
            )
        );
        bytes32 message =
            keccak256(abi.encode(keccak256("CancelAuthorization(address authorizer,bytes32 nonce)"), customer, nonce));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(CUSTOMER_KEY, keccak256(abi.encodePacked(hex"1901", domain, message)));
        usdc.cancelAuthorization(customer, nonce, v, r, s);
        vm.expectRevert(MockUSDC.InvalidAuthorization.selector);
        forwarder.execute(request);
        assertEq(forwarder.chainHashes(customer), 0);
        assertEq(usdc.balanceOf(customer), 32000);
    }

    function testExpiredTermsAndOrder() public {
        LedgerForwarder.ForwardRequestData[] memory calls = _batch(_order());
        vm.warp(1801);
        vm.expectRevert(ExchangeExecutor.InvalidOrder.selector);
        forwarder.executeAll(calls);
        vm.warp(2001);
        vm.expectRevert(ExchangeRegistry.Unavailable.selector);
        market.quote(3, address(yen), address(usd), false, 1000);
    }
}
