// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

contract ReceiptLog {
    address public immutable signer;
    uint64 public lastSeq;
    bytes32 public lastHash;

    event Committed(uint64 fromSeq, uint64 toSeq, bytes32 headHash);
    error Unauthorized();
    error InvalidRange();

    constructor(address signer_) {
        signer = signer_;
        lastHash = keccak256(abi.encode("ledgerA ReceiptLog", block.chainid, signer_));
    }

    function commit(uint64 fromSeq, uint64 toSeq, bytes32 headHash) external {
        if (msg.sender != signer) revert Unauthorized();
        if (fromSeq != lastSeq + 1 || fromSeq > toSeq) revert InvalidRange();
        lastSeq = toSeq;
        lastHash = headHash;
        emit Committed(fromSeq, toSeq, headHash);
    }
}
