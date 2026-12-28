// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IBlocklist {
    event BlocklistUpdated(address indexed account, bool blocked, address indexed actor, bytes32 reason);

    error NotConsortium(address caller);
    error ZeroAddress();
    error AlreadyBlocked(address account);
    error NotBlocked(address account);

    function isBlocked(address account) external view returns (bool);
    function blockAccount(address account, bytes32 reason) external;
    function unblockAccount(address account) external;
}
