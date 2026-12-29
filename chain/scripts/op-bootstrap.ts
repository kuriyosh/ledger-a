import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  type Hex,
  http,
  parseEther,
} from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { readDeployment } from "../../packages/config/src/deployment.ts";
import { deploy, finalizeOp, initialize } from "./raft-bootstrap.ts";

const local = process.env.APP_MODE === "local";
const runtime = local ? "chain/runtime/local" : "chain/runtime";
const dir = `${runtime}/op`;
const url = process.env.OP_RPC_URL;
assert(url);
const client = createPublicClient({ transport: http(url), cacheTime: 0 });
const chainId = await client.getChainId();
assert.equal(chainId, Number(process.env.L2_CHAIN_ID));
const genesisHash = (await client.getBlock({ blockNumber: 0n })).hash;
const rollup = JSON.parse(await readFile(`${runtime}/rollup.json`, "utf8"));
assert.equal(rollup.l2_chain_id, chainId);
assert.equal(rollup.genesis.l2.hash, genesisHash);
const adminKey = parseEnv(
  await readFile(local ? `${runtime}/keys.env` : ".env.generated", "utf8"),
).ADMIN_PRIVATE_KEY as Hex;
const admin = privateKeyToAccount(adminKey);
if (!existsSync(dir)) {
  assert.equal(
    await client.getTransactionCount({
      address: admin.address,
      blockTag: "pending",
    }),
    0,
    "Use a fresh OP deployment",
  );
  await initialize(dir, { chainId, genesisHash, adminKey });
}
const config = JSON.parse(await readFile(`${dir}/genesis.json`, "utf8"));
assert.equal(config.opGenesis, genesisHash);
assert.equal(config.relayers[0], admin.address);
const manifest = `${dir}/deployments.json`;
if (existsSync(manifest)) {
  const existing = await readDeployment(manifest);
  assert.equal(existing.chainId, chainId);
  assert.equal(existing.receiptLog, config.receiptLog);
  await finalizeOp(dir, url, existing, true);
  process.exit(0);
}
if (
  !(await client.getTransactionCount({
    address: admin.address,
    blockTag: "pending",
  }))
) {
  // OP dev accounts are public and only fund ephemeral L2 test roles.
  const faucet = createWalletClient({
    transport: http(url),
    account: mnemonicToAccount(
      "test test test test test test test test test test test junk",
    ),
  });
  for (const address of [...config.relayers, config.receiptSigner]) {
    const to = getAddress(address);
    const value = parseEther("1") - (await client.getBalance({ address: to }));
    if (value <= 0n) continue;
    const hash = await faucet.sendTransaction({ chain: null, to, value });
    assert.equal(
      (await client.waitForTransactionReceipt({ hash })).status,
      "success",
    );
  }
}
await finalizeOp(dir, url, await deploy(dir, url, adminKey));
