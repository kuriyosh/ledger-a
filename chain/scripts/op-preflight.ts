import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createPublicClient, type Hex, http, isAddressEqual } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { readDeployment } from "../../packages/config/src/deployment.ts";

const localProject = "ledgera-local-chain";
const sepoliaProject = "ledgera-chain";

export function checkProjects(local: boolean, running: string[]) {
  const incompatible = local
    ? [sepoliaProject, "ledgera-op-app", "ledgera-raft"]
    : [localProject, "ledgera-local-app", "ledgera-raft"];
  const conflict = incompatible.find((project) => running.includes(project));
  assert(!conflict, `Stop ${conflict} before switching networks`);
}

export function checkChain(
  local: boolean,
  rollup: {
    l1_chain_id: number;
    l2_chain_id: number;
    genesis: { system_config: { batcherAddr: Hex } };
  },
  chainId: number,
  batcher: Hex,
) {
  assert.equal(
    rollup.l1_chain_id,
    local ? 3151908 : sepolia.id,
    "Wrong L1 in rollup.json",
  );
  assert.equal(
    rollup.l2_chain_id,
    chainId,
    "L2 genesis does not match rollup.json",
  );
  assert(
    isAddressEqual(rollup.genesis.system_config.batcherAddr, batcher),
    "Batcher key does not match rollup.json",
  );
}

async function check(stack: string) {
  const local = stack === "local";
  const runtime = local ? "chain/runtime/local" : "chain/runtime";
  const running = execFileSync(
    "docker",
    ["ps", "--format", '{{.Label "com.docker.compose.project"}}'],
    { encoding: "utf8" },
  );
  checkProjects(local, running.split("\n"));
  // Inspect the resolved Compose values, not just .env: shell variables take priority.
  const compose = JSON.parse(readFileSync(0, "utf8"));
  assert.equal(
    compose.name,
    local ? localProject : sepoliaProject,
    "Unexpected Compose project",
  );
  const batcher = compose.services["op-batcher"].environment;
  const rpc = batcher.OP_BATCHER_L1_ETH_RPC;
  const node =
    compose.services[stack === "ha" ? "op-node-1" : "op-node"].environment;
  assert(
    node.OP_NODE_L1_ETH_RPC === rpc,
    "Batcher and op-node must use the same L1",
  );
  if (local) {
    assert(
      rpc === "http://l1-geth:8545" &&
        node.OP_NODE_L1_BEACON === "http://l1-beacon:9596",
      "External L1 in local mode",
    );
    if (!existsSync(`${runtime}/rollup.json`)) return;
  }
  const json = (file: string) =>
    JSON.parse(readFileSync(`${runtime}/${file}.json`, "utf8"));
  const rollup = json("rollup");
  const key = batcher.OP_BATCHER_PRIVATE_KEY;
  const account = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);
  checkChain(local, rollup, json("genesis").config.chainId, account.address);
  if (existsSync(`${runtime}/op/deployments.json`)) {
    const deployment = await readDeployment(`${runtime}/op/deployments.json`);
    const genesis = json("op/genesis");
    assert.equal(deployment.environment, "op");
    assert.equal(deployment.chainId, rollup.l2_chain_id);
    assert.equal(deployment.receiptLog, genesis.receiptLog);
    assert.equal(
      genesis.opGenesis,
      rollup.genesis.l2.hash,
      "Wrong OP deployment",
    );
  }
  if (!local) {
    const client = createPublicClient({
      transport: http(rpc, { retryCount: 0, timeout: 10000 }),
    });
    assert.equal(await client.getChainId(), sepolia.id, "Expected Sepolia RPC");
    const origin = rollup.genesis.l1;
    const block = await client.getBlock({ blockNumber: BigInt(origin.number) });
    assert.equal(
      block.hash,
      origin.hash,
      "Sepolia origin does not match rollup.json",
    );
  }
}

if (import.meta.main) {
  try {
    await check(process.argv[2]);
  } catch (error) {
    // RPC errors and key parsing failures can contain credentials.
    console.error(
      error instanceof assert.AssertionError
        ? error.message
        : "OP preflight failed. Check the RPC, batcher key and deployment files.",
    );
    process.exitCode = 1;
  }
}
