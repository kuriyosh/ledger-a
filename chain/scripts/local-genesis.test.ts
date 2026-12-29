import { parseEther, toHex } from "viem";
import { expect, test } from "vitest";
import { executionGenesis } from "./local-genesis.ts";

const batcher = "0xabcDEF0000000000000000000000000000000000";
const portal = "0x1111111111111111111111111111111111111111";
const contract = {
  balance: "0x0",
  code: "0x1234",
  storage: { "0x01": "0x02" },
};

test("keeps the L1 deployment intact and funds the local batcher without an RPC", () => {
  const alloc = { [portal]: contract };
  const genesis = executionGenesis(alloc, "0x123", batcher);
  expect(genesis.timestamp).toBe("0x123");
  expect(genesis.config.chainId).toBe(3151908);
  expect(genesis.alloc).toEqual({
    [portal]: contract,
    [batcher.toLowerCase()]: { balance: toHex(parseEther("10000")) },
  });
  expect(alloc).toEqual({ [portal]: contract });
});

test("cannot replace a deployed L1 contract with the batcher account", () => {
  expect(() =>
    executionGenesis({ [batcher.toLowerCase()]: contract }, "0x123", batcher),
  ).toThrow();
});
