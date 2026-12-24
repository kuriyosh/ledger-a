// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Test} from "forge-std/Test.sol";
import {KycRegistry} from "../src/KycRegistry.sol";
import {LedgerForwarder} from "../src/LedgerForwarder.sol";
import {ManagedCurrency} from "../src/ManagedCurrency.sol";
import {TravelRuleCompliance} from "../src/TravelRuleCompliance.sol";
import {TravelRuleAttestation, ITravelRuleCompliance} from "../src/interfaces/ITravelRuleCompliance.sol";
import {AccountKind, IKycRegistry, VaspStatus} from "../src/interfaces/IKycRegistry.sol";
import {CurrencyRegistry} from "../src/CurrencyRegistry.sol";
import {ExchangeRegistry} from "../src/ExchangeRegistry.sol";
import {ExchangeExecutor} from "../src/ExchangeExecutor.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

contract ExchangeExecutorTest is Test {
    KycRegistry registry;
    LedgerForwarder forwarder;
    ManagedCurrency yen;
    ManagedCurrency usd;
    TravelRuleCompliance compliance;
    ExchangeRegistry market;
    ExchangeExecutor executor;
    CurrencyRegistry currencies;
    MockUSDC usdc;
    address constant ADMIN = address(0xA1);
    address constant BANK = address(0xB1);
    address constant DEALER = address(0xC1);
    address constant INVENTORY = address(0xD1);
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
        forwarder = new LedgerForwarder(address(registry), address(this));
        compliance = new TravelRuleCompliance(address(registry), address(this));
        currencies = new CurrencyRegistry(registry);
        market = new ExchangeRegistry(currencies, address(forwarder));
        executor = new ExchangeExecutor(market, compliance, address(forwarder));
        compliance.bindExecutor(address(executor));
        yen = _token("tJPY");
        usd = _token("tUSD");
        usdc = new MockUSDC(address(this), address(forwarder));
        currencies.setCurrency(address(usdc), CurrencyRegistry.Kind.EXTERNAL);
        yen.mint(customer, 32000);
        usd.mint(INVENTORY, 500);
        usdc.mint(customer, 32000);
        vm.prank(INVENTORY);
        usd.approve(address(executor), 300);
        _publish(address(yen), 1, 160);
        _publish(address(usdc), 1, 160);
    }

    function _token(string memory name) private returns (ManagedCurrency t) {
        t = new ManagedCurrency(name, name, address(registry), address(compliance), address(forwarder), address(this));
        t.addAgent(address(this));
        compliance.bindToken(address(t));
        currencies.setCurrency(address(t), CurrencyRegistry.Kind.MANAGED);
    }

    function _publish(address input, uint256 numerator, uint256 denominator) private {
        ExchangeRegistry.Offer[] memory offers = new ExchangeRegistry.Offer[](1);
        offers[0] = ExchangeRegistry.Offer(input, address(usd), numerator, denominator, 2000, true);
        vm.prank(INVENTORY);
        market.setTerms(offers);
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

    function _request(address to, bytes memory data) private view returns (LedgerForwarder.ForwardRequestData memory) {
        return LedgerForwarder.ForwardRequestData(
            customer, to, 0, 900000, forwarder.chainHashes(customer), bytes16(uint128(1)), 3000, data, ""
        );
    }

    function _managed(ExchangeExecutor.Order memory order, bytes memory proof)
        private
        view
        returns (LedgerForwarder.ForwardRequestData memory request)
    {
        bytes memory previous = abi.encode(forwarder.chainHashes(customer));
        bytes memory data = order.recipient == customer
            ? abi.encodeCall(ExchangeExecutor.exchange, (order, previous))
            : abi.encodeCall(ExchangeExecutor.exchangeTransfer, (order, previous, proof));
        request = _request(address(executor), data);
        request.signature = _sign(CUSTOMER_KEY, forwarder.hashRequest(request));
    }

    function _proof(ExchangeExecutor.Order memory order, bool normal) private view returns (bytes memory) {
        TravelRuleAttestation memory a =
            TravelRuleAttestation(executor.hashOrder(order), customer, order.recipient, address(usd), 100, 1, 2, 1500);
        return
            abi.encode(a, _sign(TR_KEY, normal ? compliance.hashAttestation(a) : compliance.hashExchangeAttestation(a)));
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
        currencies.setCurrency(address(yen), CurrencyRegistry.Kind.NONE);
        vm.expectRevert(abi.encodeWithSelector(CurrencyRegistry.InvalidCurrency.selector, address(yen)));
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

    function testSlippageAndOneChainStep() public {
        ExchangeExecutor.Order memory o = _order();
        LedgerForwarder.ForwardRequestData memory request = _managed(o, "");
        _publish(address(yen), 99, 16000);
        vm.expectRevert(ExchangeExecutor.LimitExceeded.selector);
        forwarder.execute(request);
        assertEq(forwarder.chainHashes(customer), 0);
        _publish(address(yen), 101, 16000);
        forwarder.execute(request);
        assertEq(usd.balanceOf(customer), 101);
        assertEq(yen.balanceOf(INVENTORY), 16000);
        assertEq(usd.allowance(INVENTORY, address(executor)), 199);
        assertEq(forwarder.chainHashes(customer), forwarder.hashRequest(request));
        assertEq(forwarder.chainHashes(INVENTORY), 0);
        request = _managed(o, "");
        vm.expectRevert(ExchangeExecutor.InvalidOrder.selector);
        forwarder.execute(request);
    }

    function testExactOutputDebitsActualAmountWithoutApproval() public {
        ExchangeExecutor.Order memory o = _order();
        o.exactOutput = true;
        o.amount = 100;
        o.limit = 16000;
        LedgerForwarder.ForwardRequestData memory request = _managed(o, "");
        _publish(address(yen), 1, 161);
        vm.expectRevert(ExchangeExecutor.LimitExceeded.selector);
        forwarder.execute(request);
        _publish(address(yen), 1, 150);
        forwarder.execute(request);
        assertEq(yen.balanceOf(INVENTORY), 15000);
        assertTrue(yen.authorizationState(customer, request.requestId));
        assertEq(usd.balanceOf(customer), 100);
        assertEq(yen.allowance(customer, address(executor)), 0);
    }

    function testRejectsMissingWrongTypeAndSubstitutedApprovals() public {
        ExchangeExecutor.Order memory o = _order();
        o.recipient = RECIPIENT;
        LedgerForwarder.ForwardRequestData memory request = _managed(o, "");
        vm.expectRevert(ExchangeExecutor.InvalidApproval.selector);
        forwarder.execute(request);
        request = _managed(o, _proof(o, true));
        vm.expectPartialRevert(ITravelRuleCompliance.InvalidAttestationSigner.selector);
        forwarder.execute(request);
        bytes memory approval = _proof(o, false);
        o.salt = bytes32(uint256(8));
        request = _managed(o, approval);
        vm.expectRevert(ITravelRuleCompliance.AttestationMismatch.selector);
        forwarder.execute(request);
        assertEq(yen.balanceOf(customer), 32000);
    }

    function testRollbackIncludesTravelRuleAndApproval() public {
        ExchangeExecutor.Order memory o = _order();
        o.recipient = RECIPIENT;
        LedgerForwarder.ForwardRequestData memory request = _managed(o, _proof(o, false));
        usd.setAddressFrozen(RECIPIENT, true);
        vm.expectPartialRevert(ManagedCurrency.AccountFrozen.selector);
        forwarder.execute(request);
        assertFalse(compliance.isUsed(executor.hashOrder(o)));
        assertEq(yen.balanceOf(customer), 32000);
        assertEq(yen.allowance(customer, address(executor)), 0);
        assertEq(usd.allowance(INVENTORY, address(executor)), 300);
        assertFalse(yen.authorizationState(customer, request.requestId));
        usd.setAddressFrozen(RECIPIENT, false);
        forwarder.execute(request);
        assertTrue(compliance.isUsed(executor.hashOrder(o)));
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
        request = _request(address(executor), abi.encodeCall(ExchangeExecutor.exchange, (o, auth)));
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
        vm.prank(INVENTORY);
        usd.approve(address(executor), 99);
        vm.expectRevert();
        forwarder.execute(request);
        assertFalse(usdc.authorizationState(customer, executor.hashOrder(o)));
        assertEq(usdc.balanceOf(customer), 32000);
        vm.prank(INVENTORY);
        usd.approve(address(executor), 100);
        forwarder.execute(request);
        assertTrue(usdc.authorizationState(customer, executor.hashOrder(o)));
        assertEq(usdc.balanceOf(INVENTORY), 16000);
        assertEq(usd.balanceOf(customer), 100);
    }

    function testRecipientAndProviderAreBoundBeforeAnyApproval() public {
        ExchangeExecutor.Order memory o = _order();
        LedgerForwarder.ForwardRequestData memory request = _managed(o, "");
        o.recipient = RECIPIENT;
        request.data = abi.encodeCall(ExchangeExecutor.exchangeTransfer, (o, "", _proof(o, false)));
        vm.expectRevert(LedgerForwarder.InvalidSignature.selector);
        forwarder.execute(request);
        o.recipient = customer;
        o.inventory = address(123);
        request = _managed(o, "");
        vm.expectRevert(ExchangeExecutor.InvalidOrder.selector);
        forwarder.execute(request);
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
        LedgerForwarder.ForwardRequestData memory request = _managed(_order(), "");
        vm.warp(1801);
        vm.expectRevert(ExchangeExecutor.InvalidOrder.selector);
        forwarder.execute(request);
        vm.warp(2001);
        vm.expectRevert(ExchangeRegistry.Unavailable.selector);
        market.quote(3, address(yen), address(usd), false, 1000);
    }
}
