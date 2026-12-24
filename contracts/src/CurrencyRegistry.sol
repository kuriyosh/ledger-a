// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKycRegistry} from "./interfaces/IKycRegistry.sol";

contract CurrencyRegistry {
    enum Kind {
        NONE,
        MANAGED,
        EXTERNAL
    }
    IKycRegistry public immutable registry;
    mapping(address token => Kind) public currencies;

    event CurrencyChanged(address indexed token, Kind kind);
    error InvalidCurrency(address token);

    constructor(IKycRegistry registry_) {
        registry = registry_;
    }

    function setCurrency(address token, Kind kind) external {
        if (msg.sender != registry.consortium()) revert IKycRegistry.NotConsortium(msg.sender);
        if (kind != Kind.NONE && token.code.length == 0) revert InvalidCurrency(token);
        currencies[token] = kind;
        emit CurrencyChanged(token, kind);
    }

    function requirePair(address tokenIn, address tokenOut) public view returns (Kind input) {
        input = currencies[tokenIn];
        if (input == Kind.NONE || tokenIn == tokenOut) revert InvalidCurrency(tokenIn);
        if (currencies[tokenOut] == Kind.NONE) revert InvalidCurrency(tokenOut);
    }
}
