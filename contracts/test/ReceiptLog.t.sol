// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ReceiptLog as LedgerReceiptLog} from "../src/ReceiptLog.sol";

contract ReceiptLogTest is Test {
    function testCommitsOnlyContiguousSignedRanges() public {
        address signer = makeAddr("receipt");
        LedgerReceiptLog journal = new LedgerReceiptLog(signer);
        assertEq(journal.lastHash(), keccak256(abi.encode("ledgerA ReceiptLog", block.chainid, signer)));
        bytes32 head = keccak256("entry");
        vm.expectRevert(LedgerReceiptLog.Unauthorized.selector);
        journal.commit(1, 1, head);
        vm.startPrank(signer);
        journal.commit(1, 3, head);
        vm.expectRevert(LedgerReceiptLog.InvalidRange.selector);
        journal.commit(3, 3, head);
        vm.expectRevert(LedgerReceiptLog.InvalidRange.selector);
        journal.commit(5, 5, head);
        vm.expectRevert(LedgerReceiptLog.InvalidRange.selector);
        journal.commit(4, 3, head);
        vm.stopPrank();
        assertEq(journal.lastHash(), head);
        assertEq(journal.lastSeq(), 3);
    }
}
