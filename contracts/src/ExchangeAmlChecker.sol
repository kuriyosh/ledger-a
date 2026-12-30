// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ExchangeExecutor} from "./ExchangeExecutor.sol";
import {IAmlChecker} from "./interfaces/IAmlChecker.sol";
import {IKycRegistry} from "./interfaces/IKycRegistry.sol";

contract ExchangeAmlChecker is IAmlChecker {
    IKycRegistry public immutable registry;

    constructor(IKycRegistry registry_) {
        registry = registry_;
    }

    // Executor がトークンを直接呼ぶため、在庫口座も注文の段階で検査する。
    function check(address signer, address, bytes calldata data) external view returns (bool) {
        if (data.length < 4) return false;
        bytes4 selector = bytes4(data[:4]);
        if (selector != ExchangeExecutor.exchange.selector && selector != ExchangeExecutor.exchangeTransfer.selector) {
            return false;
        }
        (ExchangeExecutor.Order memory order,) = abi.decode(data[4:], (ExchangeExecutor.Order, bytes));
        return signer == order.payer && registry.isHolder(order.payer) && registry.isHolder(order.inventory)
            && (order.recipient == order.payer || registry.isHolder(order.recipient));
    }
}
