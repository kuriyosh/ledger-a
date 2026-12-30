// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKycRegistry} from "./interfaces/IKycRegistry.sol";
import {IAmlChecker} from "./interfaces/IAmlChecker.sol";

contract ContractRegistry {
    enum Kind {
        NONE, // 未登録
        MANAGED_CURRENCY, // 管理通貨（JPYLA・USDLA）
        EXTERNAL_CURRENCY, // 外部通貨（Mock USDC）
        APPLICATION // 業務コントラクト（ExchangeExecutor など）
    }

    struct ContractInfo {
        Kind kind;
        IAmlChecker amlChecker;
        bool active;
    }

    IKycRegistry public immutable registry;
    mapping(address target => ContractInfo) public contracts;

    event ContractChanged(address indexed target, Kind kind, IAmlChecker indexed amlChecker, bool active);
    error InvalidContract(address target);
    error InvalidChecker(address checker);
    error InvalidCurrency(address token);

    constructor(IKycRegistry registry_) {
        registry = registry_;
    }

    // Checker の差し替えは署名済みの未執行依頼にも適用される。
    function setContract(address target, Kind kind, IAmlChecker checker, bool active) external {
        if (msg.sender != registry.consortium()) revert IKycRegistry.NotConsortium(msg.sender);
        if (kind == Kind.NONE || target.code.length == 0) revert InvalidContract(target);
        if (address(checker).code.length == 0) revert InvalidChecker(address(checker));
        contracts[target] = ContractInfo(kind, checker, active);
        emit ContractChanged(target, kind, checker, active);
    }

    function currencyKind(address token) public view returns (Kind) {
        ContractInfo storage info = contracts[token];
        if (!info.active || (info.kind != Kind.MANAGED_CURRENCY && info.kind != Kind.EXTERNAL_CURRENCY)) {
            revert InvalidCurrency(token);
        }
        return info.kind;
    }

    // 片方の通貨を停止すると、登録済みの交換条件も使えなくなる。
    function requirePair(address tokenIn, address tokenOut) external view returns (Kind input) {
        if (tokenIn == tokenOut) revert InvalidCurrency(tokenIn);
        input = currencyKind(tokenIn);
        currencyKind(tokenOut);
    }
}
