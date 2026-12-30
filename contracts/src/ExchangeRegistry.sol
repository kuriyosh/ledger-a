// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {AccountKind, IKycRegistry} from "./interfaces/IKycRegistry.sol";
import {ContractRegistry} from "./ContractRegistry.sol";

contract ExchangeRegistry is ERC2771Context {
    struct Terms {
        uint256 rateNumerator;
        uint256 rateDenominator;
        uint64 validUntil;
        bool isActive;
        address inventoryAddress;
    }

    struct Offer {
        address tokenIn;
        address tokenOut;
        uint256 rateNumerator;
        uint256 rateDenominator;
        uint64 validUntil;
        bool isActive;
    }

    ContractRegistry public immutable contractRegistry;
    IKycRegistry public immutable registry;
    address private immutable _exchangeExecutor;
    mapping(uint32 vaspId => mapping(address tokenIn => mapping(address tokenOut => Terms))) private _terms;

    event TermsChanged(uint32 indexed vaspId, address indexed tokenIn, address indexed tokenOut, Terms terms);
    error UnauthorizedCaller(address caller);
    error InvalidInventory(address inventory);
    error InvalidTerms();
    error Unavailable();
    error InvalidAmount();

    constructor(ContractRegistry contractRegistry_, address forwarder, address exchangeExecutor_)
        ERC2771Context(forwarder)
    {
        _exchangeExecutor = exchangeExecutor_;
        contractRegistry = contractRegistry_;
        registry = contractRegistry_.registry();
    }

    function _checkInventory(uint32 id, address inventory) private view {
        if (
            !registry.canExchange(id) || registry.kindOf(inventory) != AccountKind.VASP_TREASURY
                || registry.vaspOf(inventory) != id
        ) {
            revert InvalidInventory(inventory);
        }
    }

    function setTerms(Offer[] calldata offers) external {
        if (!isTrustedForwarder(msg.sender)) revert UnauthorizedCaller(msg.sender);
        address inventory = _msgSender();
        uint32 id = registry.vaspOf(inventory);
        _checkInventory(id, inventory);
        if (offers.length == 0) revert InvalidTerms();
        for (uint256 i; i < offers.length; ++i) {
            Offer calldata o = offers[i];
            if (o.isActive) {
                contractRegistry.requirePair(o.tokenIn, o.tokenOut);
                if (o.validUntil <= block.timestamp || o.rateNumerator == 0 || o.rateDenominator == 0) {
                    revert InvalidTerms();
                }
            }
            Terms memory value = Terms(o.rateNumerator, o.rateDenominator, o.validUntil, o.isActive, inventory);
            _terms[id][o.tokenIn][o.tokenOut] = value;
            emit TermsChanged(id, o.tokenIn, o.tokenOut, value);
        }
    }

    function terms(uint32 id, address tokenIn, address tokenOut) external view returns (Terms memory) {
        return _terms[id][tokenIn][tokenOut];
    }

    function quote(uint32 id, address tokenIn, address tokenOut, bool exactOutput, uint256 amount)
        external
        view
        returns (address inventory, uint256 amountIn, uint256 amountOut)
    {
        contractRegistry.requirePair(tokenIn, tokenOut);
        Terms storage t = _terms[id][tokenIn][tokenOut];
        if (!t.isActive || block.timestamp > t.validUntil) revert Unavailable();
        inventory = t.inventoryAddress;
        _checkInventory(id, inventory);
        // Executor は見積もりの在庫口座が検査済みの注文と一致する場合だけ決済する。
        if (msg.sender != _exchangeExecutor && !registry.isHolder(inventory)) revert InvalidInventory(inventory);
        if (exactOutput) {
            amountOut = amount;
            amountIn = Math.mulDiv(amount, t.rateDenominator, t.rateNumerator, Math.Rounding.Ceil);
        } else {
            amountIn = amount;
            amountOut = Math.mulDiv(amount, t.rateNumerator, t.rateDenominator);
        }
        if (amountIn == 0 || amountOut == 0) revert InvalidAmount();
    }
}
