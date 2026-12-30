// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ExchangeRegistry} from "./ExchangeRegistry.sol";
import {IAmlChecker} from "./interfaces/IAmlChecker.sol";
import {IKycRegistry} from "./interfaces/IKycRegistry.sol";

contract RegistryAmlChecker is IAmlChecker {
    IKycRegistry public immutable registry;
    address public immutable market;

    constructor(IKycRegistry registry_, address market_) {
        registry = registry_;
        market = market_;
    }

    // 交換条件には自己勘定の鍵で署名するため、口座管理とは異なる資格が必要になる。
    function check(address signer, address target, bytes calldata data) external view returns (bool) {
        if (data.length < 4) return false;
        bytes4 selector = bytes4(data[:4]);
        if (target == market) return selector == ExchangeRegistry.setTerms.selector && registry.isHolder(signer);
        if (target != address(registry)) return false;
        // 遮断した口座の停止・失効も必要なため、管理操作では対象口座の保有資格を求めない。
        (bool admin,) = registry.vaspIdOfAdmin(signer);
        return admin
            && (selector == IKycRegistry.registerAccount.selector
                || selector == IKycRegistry.suspendAccount.selector
                || selector == IKycRegistry.reinstateAccount.selector
                || selector == IKycRegistry.revokeAccount.selector
                || selector == IKycRegistry.renewAccount.selector
                || selector == IKycRegistry.setVaspEndpoint.selector);
    }
}
