import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import {
  type Address,
  createPublicClient,
  encodeFunctionData,
  type Hex,
  http,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { api, waitFor } from "../../e2e/scenes/support.ts";
import { ledgerTokenAbi } from "../../packages/abis/src/index.ts";
import { readDeployment } from "../../packages/config/src/deployment.ts";

assert.equal(process.env.LEDGERA_WEB_URL, "http://127.0.0.1:13000");
const dir = process.env.RAFT_DIR ?? "chain/runtime/raft";
const deployment = await readDeployment(join(dir, "deployments.json"));
assert.equal(deployment.environment, "raft");
const client = createPublicClient({
  transport: http("http://127.0.0.1:18545"),
  cacheTime: 0,
});
assert.equal(await client.getChainId(), deployment.chainId);
const keys = parseEnv(await readFile(join(dir, "roles.env"), "utf8"));
const issuer = privateKeyToAccount(keys.ISSUER_PRIVATE_KEY as Hex);
const bankA = "vasp-a",
  bankB = "vasp-b";
async function customer(bank: string) {
  const email = `${randomUUID()}@example.test`;
  const row = await api<{ id: string }>(bank, "/v1/customers", {
    body: {
      familyName: "Ledger",
      givenName: "Test",
      country: bank === bankA ? "JP" : "SG",
      addressLine: "Test",
      dateOfBirth: "1990-01-01",
      email,
    },
  });
  await api(bank, `/v1/admin/customers/${row.id}/kyc/approve`, {
    method: "POST",
  });
  const { token } = await api<{ token: string }>(bank, "/v1/session", {
    body: { email },
  });
  const address = await waitFor(async () => {
    const user = await api<{ address: Address; kycStatus: string }>(
      bank,
      "/v1/me",
      { token },
    );
    if (user.kycStatus === "approved" && user.address) return user.address;
  }, "Customer KYC not confirmed");
  return { token, address };
}
const [a, b] = await Promise.all([customer(bankA), customer(bankB)]);
const raw = await issuer.signTransaction({
  chainId: deployment.chainId,
  nonce: await client.getTransactionCount({
    address: issuer.address,
    blockTag: "pending",
  }),
  type: "eip1559",
  gas: 250000n,
  maxFeePerGas: 1n,
  maxPriorityFeePerGas: 1n,
  to: deployment.contracts.tJPY,
  data: encodeFunctionData({
    abi: ledgerTokenAbi,
    functionName: "mint",
    args: [a.address, 1000000n],
  }),
});
const hash = await client.sendRawTransaction({ serializedTransaction: raw });
assert.equal(
  (
    await client.waitForTransactionReceipt({
      hash,
      pollingInterval: 100,
      timeout: 10000,
    })
  ).status,
  "success",
);
const { id } = await api<{ id: string }>(bankA, "/v1/me/transfers", {
  body: {
    toAddress: b.address,
    token: "tJPY",
    amount: "1000000",
    beneficiaryName: {
      primaryIdentifier: "Ledger",
      secondaryIdentifier: "Test",
    },
  },
  token: a.token,
});
async function status() {
  const tx = await api<{
    refId: Hex;
    txHash: Hex;
    status: string;
    errorCode: string;
  }>(bankA, `/v1/me/transfers/${id}`, { token: a.token });
  assert.notEqual(tx.status, "failed", tx.errorCode);
  return tx;
}
const refId = await waitFor(async () => {
  const tx = await status();
  if (!tx.refId) return;
  const { messages } = await api<{
    messages: { refId: Hex; status: string; nameMatch: boolean }[];
  }>(bankB, "/v1/admin/travel-rule?direction=in");
  const item = messages.find(
    (item) => item.refId === tx.refId && item.status === "pending",
  );
  if (item) {
    assert(item.nameMatch);
    return item.refId;
  }
}, "Missing Travel Rule approval request");
await api(bankB, `/v1/admin/travel-rule/${refId}/approve`, { method: "POST" });
const tx = await waitFor(async () => {
  const tx = await status();
  if (tx.status === "confirmed") return tx;
}, "Transfer not confirmed");
assert.equal(
  (await api<{ tJPY: string }>(bankB, "/v1/me/balances", { token: b.token }))
    .tJPY,
  "1000000",
);
const receipt = await client.getTransactionReceipt({ hash: tx.txHash });
await waitFor(async () => {
  const indexer = await api<{ finalizedBlock: string }>(
    "indexer",
    "/v1/status",
  );
  const summary = await api<{ lastBlock: string; violations: number }>(
    "auditor",
    "/v1/fifo/summary",
  );
  if (
    BigInt(indexer.finalizedBlock) >= receipt.blockNumber &&
    BigInt(summary.lastBlock) >= receipt.blockNumber
  ) {
    assert.equal(summary.violations, 0);
    return true;
  }
}, "Indexer and auditor did not catch up");
console.log(
  "Raft E2E: customer registration, KYC, mint, inter-VASP transfer, Travel Rule, balances and audit passed",
);
