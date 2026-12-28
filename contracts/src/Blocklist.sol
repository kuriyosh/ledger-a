// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IBlocklist} from "./interfaces/IBlocklist.sol";
import {IKycRegistry} from "./interfaces/IKycRegistry.sol";

contract Blocklist is IBlocklist {
    IKycRegistry private immutable _registry;

    // The execution client reads this mapping directly at slot 0.
    mapping(address account => bool) public isBlocked;

    constructor(IKycRegistry registry) {
        _registry = registry;
    }

    modifier onlyConsortium() {
        if (msg.sender != _registry.consortium()) revert NotConsortium(msg.sender);
        _;
    }

    function blockAccount(address account, bytes32 reason) external onlyConsortium {
        if (account == address(0)) revert ZeroAddress();
        if (isBlocked[account]) revert AlreadyBlocked(account);
        isBlocked[account] = true;
        emit BlocklistUpdated(account, true, msg.sender, reason);
    }

    function unblockAccount(address account) external onlyConsortium {
        if (!isBlocked[account]) revert NotBlocked(account);
        delete isBlocked[account];
        emit BlocklistUpdated(account, false, msg.sender, bytes32(0));
    }
}
