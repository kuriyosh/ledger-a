// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Test} from "forge-std/Test.sol";

import {AtomicSwap} from "../src/AtomicSwap.sol";
import {KycRegistry} from "../src/KycRegistry.sol";
import {LedgerForwarder} from "../src/LedgerForwarder.sol";
import {LedgerToken} from "../src/LedgerToken.sol";
import {TravelRuleCompliance} from "../src/TravelRuleCompliance.sol";
import {IAtomicSwap, Quote} from "../src/interfaces/IAtomicSwap.sol";
import {AccountKind, IKycRegistry} from "../src/interfaces/IKycRegistry.sol";

contract SwapVectorToken is ERC20 {
    constructor() ERC20("Vector Token", "VEC") {}

    function mint(address account, uint256 amount) external {
        _mint(account, amount);
    }
}

contract AtomicSwapTest is Test {
    uint256 private constant MAKER_KEY = 4;
    uint256 private constant TAKER_KEY = 3;
    address private constant VASP_A_ADMIN = address(0xA1);
    address private constant VASP_B_ADMIN = address(0xB1);

    KycRegistry private registry;
    LedgerForwarder private forwarder;
    AtomicSwap private swap;
    LedgerToken private yen;
    LedgerToken private dollars;
    address private maker;
    address private taker;

    function setUp() public {
        vm.warp(1000);
        maker = vm.addr(MAKER_KEY);
        taker = vm.addr(TAKER_KEY);

        KycRegistry implementation = new KycRegistry(address(0));
        registry = KycRegistry(
            address(new ERC1967Proxy(address(implementation), abi.encodeCall(IKycRegistry.initialize, (address(this)))))
        );
        registry.registerVasp(1, VASP_A_ADMIN, VASP_A_ADMIN, "VASP A", "");
        registry.registerVasp(2, VASP_B_ADMIN, VASP_B_ADMIN, "VASP B", "");
        vm.prank(VASP_A_ADMIN);
        registry.registerAccount(taker, AccountKind.CUSTOMER, 0);
        vm.prank(VASP_A_ADMIN);
        registry.registerAccount(maker, AccountKind.VASP_TREASURY, 0);

        forwarder = new LedgerForwarder(address(registry), address(this));
        TravelRuleCompliance compliance = new TravelRuleCompliance(address(registry), address(this));
        yen = new LedgerToken(
            "Test Yen", "tJPY", address(registry), address(compliance), address(forwarder), address(this)
        );
        dollars = new LedgerToken(
            "Test Dollar", "tUSD", address(registry), address(compliance), address(forwarder), address(this)
        );
        swap = new AtomicSwap(address(forwarder), address(this));
        swap.setSupportedToken(address(yen), true);
        swap.setSupportedToken(address(dollars), true);
        yen.addAgent(address(this));
        dollars.addAgent(address(this));
        yen.mint(taker, 1_000);
        dollars.mint(maker, 20);
        vm.prank(maker);
        dollars.approve(address(swap), type(uint256).max);
    }

    function testFillsBothLegsAndConsumesNonce() public {
        Quote memory quote = _quote();
        _approve(quote.takerAmount);
        bytes memory signature = _sign(quote);
        bytes32 digest = swap.hashQuote(quote);
        vm.expectEmit(true, true, true, true, address(swap));
        emit IAtomicSwap.Filled(digest, maker, taker, address(dollars), 15, address(yen), 100);
        vm.prank(taker);
        swap.fill(quote, signature);
        _assertFilled();
        assertTrue(swap.isNonceUsed(maker, quote.nonce));

        vm.expectRevert(abi.encodeWithSelector(IAtomicSwap.QuoteNonceUsed.selector, maker, quote.nonce));
        vm.prank(taker);
        swap.fill(quote, signature);
    }

    function testRejectsOtherCallerTamperingExpiryAndUnsupportedTokens() public {
        Quote memory quote = _quote();
        bytes memory signature = _sign(quote);
        vm.expectRevert(abi.encodeWithSelector(IAtomicSwap.NotTaker.selector, address(this)));
        swap.fill(quote, signature);

        quote.makerAmount += 1;
        vm.expectRevert(IAtomicSwap.InvalidMakerSignature.selector);
        vm.prank(taker);
        swap.fill(quote, signature);
        assertFalse(swap.isNonceUsed(maker, quote.nonce));

        quote = _quote();
        swap.setSupportedToken(address(dollars), false);
        vm.expectRevert(abi.encodeWithSelector(IAtomicSwap.UnsupportedToken.selector, address(dollars)));
        vm.prank(taker);
        swap.fill(quote, signature);

        swap.setSupportedToken(address(dollars), true);
        quote.makerToken = address(yen);
        vm.expectRevert(abi.encodeWithSelector(IAtomicSwap.IdenticalTokens.selector, address(yen)));
        vm.prank(taker);
        swap.fill(quote, signature);

        quote = _quote();
        vm.warp(quote.expiry + 1);
        vm.expectRevert(abi.encodeWithSelector(IAtomicSwap.QuoteExpired.selector, quote.expiry));
        vm.prank(taker);
        swap.fill(quote, signature);
    }

    function testCancelOnlyChangesTheCallersNonce() public {
        Quote memory quote = _quote();
        bytes memory signature = _sign(quote);
        vm.prank(taker);
        swap.cancel(quote.nonce);
        assertFalse(swap.isNonceUsed(maker, quote.nonce));

        vm.prank(maker);
        swap.cancel(quote.nonce);
        vm.expectRevert(abi.encodeWithSelector(IAtomicSwap.QuoteNonceUsed.selector, maker, quote.nonce));
        vm.prank(taker);
        swap.fill(quote, signature);
    }

    function testMakerShortfallRollsBackFirstLegAllowanceAndNonce() public {
        Quote memory quote = _quote();
        quote.makerAmount = 21;
        _approve(quote.takerAmount);
        bytes memory signature = _sign(quote);
        vm.expectRevert(abi.encodeWithSelector(LedgerToken.InsufficientUnfrozenBalance.selector, maker, 20, 21));
        vm.prank(taker);
        swap.fill(quote, signature);

        _assertUnfilled();
        assertEq(yen.allowance(taker, address(swap)), quote.takerAmount);
        assertFalse(swap.isNonceUsed(maker, quote.nonce));
    }

    function testDeliveryFailureRollsBackBothApprovalsAndBothForwarderNonces() public {
        vm.prank(maker);
        dollars.approve(address(swap), 0);
        Quote memory quote = _quote();
        quote.makerAmount = 21;
        LedgerForwarder.ForwardRequestData[] memory requests = _batch(quote, _sign(quote));
        vm.expectRevert(abi.encodeWithSelector(LedgerToken.InsufficientUnfrozenBalance.selector, maker, 20, 21));
        forwarder.executeAll(requests);
        _assertUnfilled();
        assertEq(yen.allowance(taker, address(swap)), 0);
        assertEq(dollars.allowance(maker, address(swap)), 0);
        assertEq(forwarder.chainHashes(taker), bytes32(0));
        assertEq(forwarder.chainHashes(maker), bytes32(0));
        assertFalse(swap.isNonceUsed(maker, quote.nonce));
    }

    function testForwarderBatchesApproveAndFill() public {
        vm.prank(maker);
        dollars.approve(address(swap), 0);
        Quote memory quote = _quote();
        LedgerForwarder.ForwardRequestData[] memory requests = _batch(quote, _sign(quote));
        forwarder.executeAll(requests);
        _assertFilled();
        assertEq(yen.allowance(taker, address(swap)), 0);
        assertEq(forwarder.chainHashes(taker), forwarder.hashBatch(requests, taker));
        assertEq(forwarder.chainHashes(maker), forwarder.hashBatch(requests, maker));
        assertEq(dollars.allowance(maker, address(swap)), 0);
    }

    function testBlockedTakerCannotApproveOrSwap() public {
        Quote memory quote = _quote();
        bytes memory signature = _sign(quote);
        LedgerForwarder.ForwardRequestData[] memory requests = _batch(quote, signature);
        registry.blockAccount(taker, bytes32(0));

        vm.expectRevert(abi.encodeWithSelector(LedgerForwarder.SignerNotAllowed.selector, taker));
        forwarder.executeAll(requests);
        assertEq(yen.allowance(taker, address(swap)), 0);
        assertEq(forwarder.chainHashes(taker), bytes32(0));
        assertFalse(swap.isNonceUsed(maker, quote.nonce));

        _approve(quote.takerAmount);
        vm.expectRevert(abi.encodeWithSelector(LedgerToken.AccountNotEligible.selector, taker));
        vm.prank(taker);
        swap.fill(quote, signature);
        _assertUnfilled();
    }

    function testAcceptsTypeScriptQuoteVector() public {
        string memory json = vm.readFile("../packages/shared/test/vectors/quote.json");
        vm.chainId(vm.parseJsonUint(json, ".domain.chainId"));
        address verifier = vm.parseJsonAddress(json, ".domain.verifyingContract");
        vm.etch(verifier, address(swap).code);
        AtomicSwap vectorSwap = AtomicSwap(verifier);
        // Etching the fixed verifier copies code without the constructor's owner storage.
        vm.prank(address(0));
        vectorSwap.transferOwnership(address(this));
        Quote memory quote = Quote({
            maker: vm.parseJsonAddress(json, ".message.maker"),
            taker: vm.parseJsonAddress(json, ".message.taker"),
            makerToken: vm.parseJsonAddress(json, ".message.makerToken"),
            takerToken: vm.parseJsonAddress(json, ".message.takerToken"),
            makerAmount: vm.parseUint(vm.parseJsonString(json, ".message.makerAmount")),
            takerAmount: vm.parseUint(vm.parseJsonString(json, ".message.takerAmount")),
            expiry: uint64(vm.parseUint(vm.parseJsonString(json, ".message.expiry"))),
            nonce: vm.parseUint(vm.parseJsonString(json, ".message.nonce"))
        });
        bytes memory tokenCode = address(new SwapVectorToken()).code;
        vm.etch(quote.makerToken, tokenCode);
        vm.etch(quote.takerToken, tokenCode);
        vectorSwap.setSupportedToken(quote.makerToken, true);
        vectorSwap.setSupportedToken(quote.takerToken, true);
        SwapVectorToken(quote.makerToken).mint(quote.maker, quote.makerAmount);
        SwapVectorToken(quote.takerToken).mint(quote.taker, quote.takerAmount);
        vm.prank(quote.maker);
        IERC20(quote.makerToken).approve(verifier, quote.makerAmount);
        vm.prank(quote.taker);
        IERC20(quote.takerToken).approve(verifier, quote.takerAmount);

        assertEq(vectorSwap.hashQuote(quote), vm.parseJsonBytes32(json, ".hash"));
        bytes memory signature = vm.parseJsonBytes(json, ".signature");
        vm.prank(quote.taker);
        vectorSwap.fill(quote, signature);
        assertEq(IERC20(quote.makerToken).balanceOf(quote.taker), quote.makerAmount);
        assertEq(IERC20(quote.takerToken).balanceOf(quote.maker), quote.takerAmount);
    }

    function _approve(uint256 amount) private {
        vm.prank(taker);
        yen.approve(address(swap), amount);
    }

    function _quote() private view returns (Quote memory) {
        return Quote({
            maker: maker,
            taker: taker,
            makerToken: address(dollars),
            takerToken: address(yen),
            makerAmount: 15,
            takerAmount: 100,
            expiry: 2_000,
            nonce: 1
        });
    }

    function _sign(Quote memory quote) private view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(MAKER_KEY, swap.hashQuote(quote));
        return abi.encodePacked(r, s, v);
    }

    function _batch(Quote memory quote, bytes memory signature)
        private
        view
        returns (LedgerForwarder.ForwardRequestData[] memory requests)
    {
        requests = new LedgerForwarder.ForwardRequestData[](3);
        requests[0] = _request(taker, address(yen), abi.encodeCall(IERC20.approve, (address(swap), quote.takerAmount)));
        requests[1] =
            _request(maker, address(dollars), abi.encodeCall(IERC20.approve, (address(swap), quote.makerAmount)));
        requests[2] = _request(taker, address(swap), abi.encodeCall(IAtomicSwap.fill, (quote, signature)));
        for (uint256 i; i < 3; ++i) {
            (uint8 v, bytes32 r, bytes32 s) =
                vm.sign(i == 1 ? MAKER_KEY : TAKER_KEY, forwarder.hashBatch(requests, requests[i].from));
            requests[i].signature = abi.encodePacked(r, s, v);
        }
    }

    function _request(address from, address to, bytes memory data)
        private
        view
        returns (LedgerForwarder.ForwardRequestData memory)
    {
        return LedgerForwarder.ForwardRequestData(
            from, to, 0, 600000, forwarder.chainHashes(from), bytes16(uint128(1)), 2000, data, ""
        );
    }

    function _assertFilled() private view {
        assertEq(yen.balanceOf(taker), 900);
        assertEq(yen.balanceOf(maker), 100);
        assertEq(dollars.balanceOf(taker), 15);
        assertEq(dollars.balanceOf(maker), 5);
        assertEq(yen.balanceOf(address(swap)), 0);
        assertEq(dollars.balanceOf(address(swap)), 0);
    }

    function _assertUnfilled() private view {
        assertEq(yen.balanceOf(taker), 1_000);
        assertEq(yen.balanceOf(maker), 0);
        assertEq(dollars.balanceOf(taker), 0);
        assertEq(dollars.balanceOf(maker), 20);
    }
}
