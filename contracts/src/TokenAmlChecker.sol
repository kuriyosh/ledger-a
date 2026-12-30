// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IAmlChecker} from "./interfaces/IAmlChecker.sol";
import {IKycRegistry} from "./interfaces/IKycRegistry.sol";

contract TokenAmlChecker is IAmlChecker {
    IKycRegistry public immutable registry;
    address public immutable executor;

    constructor(IKycRegistry registry_, address executor_) {
        registry = registry_;
        executor = executor_;
    }

    // transferFrom の署名者は引落元とは限らないため、残高が動く両口座を検査する。
    function check(address signer, address, bytes calldata data) external view returns (bool) {
        if (data.length < 4) return false;
        bytes4 selector = bytes4(data[:4]);
        if (selector == IERC20.transfer.selector && data.length == 68) {
            (address recipient,) = abi.decode(data[4:], (address, uint256));
            return registry.isHolder(signer) && registry.isHolder(recipient);
        }
        if (selector == IERC20.transferFrom.selector && data.length == 100) {
            (address owner, address recipient,) = abi.decode(data[4:], (address, address, uint256));
            return registry.isHolder(owner) && registry.isHolder(recipient);
        }
        if (selector == IERC20.approve.selector && data.length == 68) {
            (address spender, uint256 amount) = abi.decode(data[4:], (address, uint256));
            return spender == executor && amount != type(uint256).max && registry.isHolder(signer);
        }
        return false;
    }
}
