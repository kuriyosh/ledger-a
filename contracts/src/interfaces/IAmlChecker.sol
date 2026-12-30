// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IAmlChecker {
    function check(address signer, address target, bytes calldata data) external view returns (bool);
}
