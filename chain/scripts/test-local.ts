import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createPublicClient, http } from "viem";
import { readDeployment } from "../../packages/config/src/deployment.ts";

const root = "chain/runtime/local";
const rollup = JSON.parse(await readFile(`${root}/rollup.json`, "utf8"));
const deployment = await readDeployment(`${root}/op/deployments.json`);
const rpc = "http://127.0.0.1:8545";
const client = createPublicClient({ transport: http(rpc) });
const signal = AbortSignal.timeout(300_000);
const status = async () => {
  const response = await fetch(`${rpc}/rollup`, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "optimism_syncStatus",
    }),
  });
  assert(response.ok);
  const { result } = await response.json();
  return result;
};

assert.equal(deployment.environment, "op");
assert.equal(await client.getChainId(), deployment.chainId);
assert.equal(
  (await client.getBlock({ blockNumber: 0n })).hash,
  rollup.genesis.l2.hash,
);
const bootstrap = BigInt(deployment.auditStartBlock - 1);
assert.equal(
  (await client.getBlock({ blockNumber: bootstrap })).hash,
  deployment.bootstrapHash,
);
const start = await status();
const target = start.unsafe_l2.number + 1;
console.log(`Waiting for local L2 block ${target} to finalize through L1`);
while (true) {
  await sleep(3000, undefined, { signal });
  const state = await status();
  if (
    state.finalized_l1.number <= start.finalized_l1.number ||
    state.finalized_l2.number < target
  )
    continue;
  assert(
    state.unsafe_l2.number >= state.safe_l2.number &&
      state.safe_l2.number >= state.finalized_l2.number,
  );
  const final = await client.getBlock({ blockTag: "finalized" });
  assert(final.number >= BigInt(target));
  const response = await fetch("http://127.0.0.1:13000/api/indexer/v1/status", {
    signal,
  });
  assert(response.ok);
  const index = await response.json();
  if (BigInt(index.finalizedBlock) < BigInt(target)) continue;
  assert(index.enforcementEnabled);
  console.log(
    `Finalized: L1 ${state.finalized_l1.number}, L2 ${final.number}, Indexer ${index.finalizedBlock}`,
  );
  break;
}
