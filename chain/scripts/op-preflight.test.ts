import { sepolia } from "viem/chains";
import { expect, test } from "vitest";
import { checkChain, checkProjects } from "./op-preflight.ts";

const batcher = "0x1111111111111111111111111111111111111111";
const rollup = {
  l1_chain_id: 3151908,
  l2_chain_id: 901,
  genesis: { system_config: { batcherAddr: batcher } },
} as const;

test("allows restarting the same network alongside unrelated projects", () => {
  checkProjects(true, ["ledgera-local-chain", "ledgera-local-app", "other"]);
  checkProjects(false, ["ledgera-chain", "ledgera-op-app", "other"]);
});

test.each([
  [true, "ledgera-chain"],
  [true, "ledgera-op-app"],
  [false, "ledgera-local-chain"],
  [false, "ledgera-local-app"],
  [true, "ledgera-raft"],
  [false, "ledgera-raft"],
] as const)(
  "rejects a conflicting environment (local=%s, project=%s)",
  (local, project) => {
    expect(() => checkProjects(local, [project])).toThrow(`Stop ${project}`);
  },
);

test("rejects a swapped L1 even if both deployments use the same L2 chain ID", () => {
  const remote = { ...rollup, l1_chain_id: sepolia.id };
  checkChain(true, rollup, 901, batcher);
  checkChain(false, remote, 901, batcher);
  expect(() => checkChain(true, remote, 901, batcher)).toThrow("Wrong L1");
  expect(() => checkChain(false, rollup, 901, batcher)).toThrow("Wrong L1");
});

test("rejects a mismatched genesis or batcher before startup", () => {
  expect(() => checkChain(true, rollup, 902, batcher)).toThrow("L2 genesis");
  expect(() =>
    checkChain(true, rollup, 901, "0x2222222222222222222222222222222222222222"),
  ).toThrow("Batcher key");
});
