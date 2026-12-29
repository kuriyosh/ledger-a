// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ExchangeExecutor} from "./ExchangeExecutor.sol";
import {CurrencyRegistry} from "./CurrencyRegistry.sol";

contract CustomerAccount is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    address public immutable forwarder;
    ExchangeExecutor public immutable executor;
    CurrencyRegistry public immutable currencies;

    error Unauthorized();
    error InvalidOperation();

    constructor(ExchangeExecutor executor_) {
        executor = executor_;
        forwarder = executor_.trustedForwarder();
        currencies = executor_.market().currencies();
    }

    // The signed target stays the token or exchange so receipts and travel-rule proofs identify the actual operation.
    function spend(address target, bytes calldata data) external nonReentrant {
        if (msg.sender != forwarder) revert Unauthorized();
        if (data.length < 4) revert InvalidOperation();
        bytes4 selector = bytes4(data[:4]);
        if (target != address(executor)) {
            if (selector != IERC20.transfer.selector || currencies.currencies(target) != CurrencyRegistry.Kind.MANAGED)
            {
                revert InvalidOperation();
            }
            (address recipient, uint256 amount) = abi.decode(data[4:], (address, uint256));
            IERC20(target).safeTransfer(recipient, amount);
            return;
        }

        bool self = selector == ExchangeExecutor.exchange.selector;
        if (!self && selector != ExchangeExecutor.exchangeTransfer.selector) revert InvalidOperation();
        (ExchangeExecutor.Order memory order, bytes memory auth) = abi.decode(data[4:], (ExchangeExecutor.Order, bytes));
        if (order.payer != address(this) || auth.length != 0) revert InvalidOperation();
        currencies.requirePair(order.tokenIn, order.tokenOut);
        IERC20 token = IERC20(order.tokenIn);
        token.forceApprove(target, order.exactOutput ? order.limit : order.amount);
        if (self) executor.exchange(order, "");
        else executor.exchangeTransfer(order, "");
        token.forceApprove(target, 0);
        if (token.allowance(address(this), target) != 0) revert InvalidOperation();
    }
}
