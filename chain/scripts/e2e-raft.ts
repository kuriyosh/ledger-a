import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import {
  type Address,
  createPublicClient,
  decodeFunctionData,
  encodeFunctionData,
  type Hex,
  http,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  api,
  depositTjpy,
  issueTjpy,
  treasuryStatus,
  waitFor,
} from "../../e2e/support.ts";
import {
  verifyExchangeTransfer,
  verifyExternal,
  verifySwaps,
} from "../../e2e/swaps.ts";
import {
  ledgerForwarderAbi,
  managedCurrencyAbi,
} from "../../packages/abis/src/index.ts";
import { readDeployment } from "../../packages/config/src/deployment.ts";
import {
  forwardId,
  hashForwardRequest,
} from "../../packages/shared/src/forward-request.ts";
import { requestId } from "../../packages/shared/src/intent.ts";

for (const url of [process.env.LEDGERA_WEB_URL, process.env.RAFT_RPC_URL]) {
  assert.match(url ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
}
const client = createPublicClient({
  transport: http(process.env.RAFT_RPC_URL),
  cacheTime: 0,
});
assert.equal(await client.getChainId(), 202611);
const overview = (token?: "tJPY" | "tUSD") =>
  api<{
    totalSupply: string;
    treasuries: Record<"a" | "b", { minted: string; balance: string }>;
    issues: { status: string; txHash: Hex }[];
  }>("demo", `/v1/issuer/overview${token ? `?token=${token}` : ""}`);
const initial = await overview();
assert.equal(initial.totalSupply, "0");
assert.equal(initial.treasuries.a.minted, "0");
assert.equal(initial.treasuries.b.minted, "0");
const bankA = "vasp-a",
  bankB = "vasp-b";
async function customer(bank: string) {
  const email = `${randomUUID()}@example.test`;
  const row = await api<{ id: string }>(bank, "/v1/customers", {
    body: {
      familyName: "RaftPrivacyTest",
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
  return { token, address, id: row.id };
}
const [a, b] = await Promise.all([customer(bankA), customer(bankB)]);
const recipient = await customer(bankA);
const dir = process.env.RAFT_DIR;
assert(dir);
const roles = parseEnv(await readFile(join(dir, "roles.env"), "utf8"));
const gateway = roles.GATEWAY_ADDRESS as Address;
const balance = () => client.getBalance({ address: gateway });
const before = await balance();
const rejection = {
  requestId: requestId(),
  toAddress: recipient.address,
  amount: "7",
  token: "tJPY",
};
const start = performance.now();
const reject = () =>
  api<{
    status: string;
    errorCode: string;
    receiptSeq: null;
    txHash: null;
    id: string;
  }>(bankA, "/v1/me/transfers", {
    body: rejection,
    token: a.token,
    status: 422,
  });
const refused = await reject();
console.log(
  "Preflight rejection (HTTP ms):",
  Math.round(performance.now() - start),
);
assert.equal(refused.status, "rejected");
assert.equal(refused.errorCode, "INSUFFICIENT_AVAILABLE_BALANCE");
assert.equal(refused.receiptSeq, null);
assert.equal(refused.txHash, null);
assert.equal((await reject()).id, refused.id);
assert.equal(await balance(), before);
await api(bankA, "/v1/me/transfers", {
  body: { ...rejection, amount: "8" },
  token: a.token,
  status: 409,
});
await api(bankA, `/v1/me/requests/${rejection.requestId}`, {
  token: recipient.token,
  status: 404,
});
const usdIssue = { token: "tUSD", amount: "3456789", requestId: requestId() };
const mintUsd = () =>
  api<{ txHash: Hex }>("demo", "/v1/treasury/a/issue", { body: usdIssue });
const usdTx = await mintUsd();
assert.equal((await mintUsd()).txHash, usdTx.txHash);
await api("demo", "/v1/treasury/a/issue", {
  body: { ...usdIssue, token: "tJPY" },
  status: 409,
});
assert.equal((await treasuryStatus("a")).balances.tUSD, usdIssue.amount);
assert.equal((await overview()).totalSupply, "0");
const amount = "1000000";
for (const bank of ["a", "b"] as const) {
  const key = requestId();
  const issued = await issueTjpy(bank, amount, key);
  assert.equal((await issueTjpy(bank, amount, key)).txHash, issued.txHash);
  assert.equal((await treasuryStatus(bank)).balance, amount);
}
const issued = await overview();
assert.equal(issued.totalSupply, "2000000");
assert.deepEqual(
  issued.issues.map((row) => row.status),
  ["confirmed", "confirmed"],
);
await depositTjpy("a", a.address, amount);
assert.equal((await treasuryStatus("a")).balance, "0");
await issueTjpy("b", "500000", requestId());
const { treasuries } = await overview();
assert.equal(treasuries.a.minted, amount);
assert.equal(treasuries.a.balance, "0");
assert.equal(treasuries.b.minted, "1500000");
assert.equal(treasuries.b.balance, "1500000");
await api("demo", "/v1/treasury/a/deposit", {
  body: { token: "tUSD", to: a.address, amount: "1000000" },
});
const usd = await overview("tUSD");
assert.equal(usd.totalSupply, usdIssue.amount);
assert.equal(usd.treasuries.a.minted, usdIssue.amount);
assert.equal(usd.treasuries.a.balance, "2456789");
assert.equal(usd.treasuries.b.minted, "0");
assert.equal(usd.treasuries.b.balance, "0");
assert.deepEqual(
  usd.issues.map((row) => row.txHash),
  [usdTx.txHash],
);
assert.deepEqual((await treasuryStatus("a")).balances, {
  tJPY: "0",
  tUSD: "2456789",
});
assert.equal(
  (await api<{ tUSD: string }>(bankA, "/v1/me/balances", { token: a.token }))
    .tUSD,
  "1000000",
);
assert.equal(
  (await api<{ tJPY: string }>(bankA, "/v1/me/balances", { token: a.token }))
    .tJPY,
  amount,
);
await verifySwaps(client, a, recipient.token);
const { id, requestId: transferId } = await api<{
  id: string;
  requestId: string;
}>(bankA, "/v1/me/transfers", {
  status: 202,
  body: {
    toAddress: b.address,
    token: "tJPY",
    amount: "1000000",
    beneficiaryName: {
      primaryIdentifier: "RaftPrivacyTest",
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
    messages: {
      refId: Hex;
      requestId: string;
      status: string;
      nameMatch: boolean;
    }[];
  }>(bankB, "/v1/admin/travel-rule?direction=in");
  const item = messages.find(
    (item) => item.refId === tx.refId && item.status === "pending",
  );
  if (item) {
    assert.equal(item.requestId, transferId);
    assert(item.nameMatch);
    return item.refId;
  }
}, "Missing Travel Rule approval request");
const sent = await api<{ messages: { refId: Hex; requestId: string }[] }>(
  bankA,
  "/v1/admin/travel-rule?direction=out",
);
assert.equal(
  sent.messages.find((row) => row.refId === refId)?.requestId,
  transferId,
);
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
assert.equal(receipt.from.toLowerCase(), gateway.toLowerCase());
assert((await balance()) < before);
for (const address of [
  a.address,
  b.address,
  roles.VASP_A_ADMIN_ADDRESS,
  roles.VASP_B_ADMIN_ADDRESS,
  roles.VASP_A_TREASURY_ADDRESS,
  roles.VASP_B_TREASURY_ADDRESS,
])
  assert.equal(await client.getBalance({ address: address as Address }), 0n);
const stream = await fetch(
  `${process.env.LEDGERA_WEB_URL}/api/${bankA}/v1/me/requests/${transferId}`,
  {
    headers: {
      Authorization: `Bearer ${a.token}`,
      Accept: "text/event-stream",
    },
    signal: AbortSignal.timeout(5000),
  },
);
assert.equal(stream.status, 200);
assert.match(await stream.text(), /"status":"confirmed"/);
type Movement = {
  id: string;
  status: string;
  txHash: Hex;
  requestId: string;
  errorCode?: string;
};
async function sendUsd(amount: string) {
  const body = {
    requestId: requestId(),
    token: "tUSD",
    toAddress: recipient.address,
    amount,
  };
  return api<Movement>(bankA, "/v1/me/transfers", {
    token: a.token,
    body,
    status: 202,
  });
}
const one = await sendUsd("10000");
const two = await sendUsd("20000");
async function confirmed(row: Movement, owner = a) {
  const movement = await waitFor(async () => {
    const current = await api<Movement>(bankA, `/v1/me/transfers/${row.id}`, {
      token: owner.token,
    });
    assert.notEqual(current.status, "failed", current.errorCode);
    if (current.status === "confirmed") return current;
  }, "Consecutive transfer not confirmed");
  const transaction = await client.getTransaction({ hash: movement.txHash });
  const call = decodeFunctionData({
    abi: ledgerForwarderAbi,
    data: transaction.input,
  });
  assert(call.functionName === "execute" && transaction.to);
  const message = call.args[0];
  assert.equal(message.requestId, forwardId(row.requestId));
  assert.equal(message.from, owner.address);
  const debit = decodeFunctionData({
    abi: managedCurrencyAbi,
    data: message.data,
  });
  assert(debit.functionName === "transferWithChainHash");
  assert.equal(debit.args[0], owner.address);
  assert.equal(debit.args[3], message.prevChainHash);
  assert(
    await client.readContract({
      address: message.to,
      abi: managedCurrencyAbi,
      functionName: "authorizationState",
      args: [owner.address, message.requestId],
    }),
  );
  return {
    previous: message.prevChainHash,
    next: hashForwardRequest(
      { chainId: 202611, verifyingContract: transaction.to },
      message,
    ),
  };
}
const [previous, first, second] = await Promise.all([
  confirmed({ ...tx, id, requestId: transferId }),
  confirmed(one),
  confirmed(two),
]);
assert.equal(first.previous, previous.next);
assert.equal(second.previous, first.next);
assert.equal(
  (await api<{ tUSD: string }>(bankA, "/v1/me/balances", { token: a.token }))
    .tUSD,
  "970000",
);
console.log(
  "Consecutive cross-currency transfers and signed request IDs passed",
);
const { contracts } = await readDeployment(join(dir, "deployments.json"));
const issuer = privateKeyToAccount(roles.ISSUER_PRIVATE_KEY as Hex);
async function freezeRecipient(freeze: boolean) {
  const raw = await issuer.signTransaction({
    chainId: 202611,
    type: "eip1559",
    to: contracts.tUSD,
    gas: 120000n,
    nonce: await client.getTransactionCount({
      address: issuer.address,
      blockTag: "pending",
    }),
    maxFeePerGas: 1n,
    maxPriorityFeePerGas: 1n,
    data: encodeFunctionData({
      abi: managedCurrencyAbi,
      functionName: "setAddressFrozen",
      args: [recipient.address, freeze],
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
}
await freezeRecipient(true);
const frozen = await api<Movement>(bankA, "/v1/me/transfers", {
  token: a.token,
  status: 422,
  body: { token: "tUSD", toAddress: recipient.address, amount: "5" },
});
assert.equal(frozen.errorCode, "ACCOUNT_FROZEN");
const cancellationHash = await waitFor(async () => {
  const current = await client.readContract({
    address: contracts.ledgerForwarder,
    abi: ledgerForwarderAbi,
    functionName: "chainHashes",
    args: [a.address],
  });
  if (current !== second.next) return current;
}, "Missing signed cancellation after Gateway rejection");
assert.equal(
  (await api<{ tUSD: string }>(bankA, "/v1/me/balances", { token: a.token }))
    .tUSD,
  "970000",
);
await freezeRecipient(false);
const resumed = await confirmed(await sendUsd("7"));
assert.equal(resumed.previous, cancellationHash);
assert.equal(
  (await api<{ tUSD: string }>(bankA, "/v1/me/balances", { token: a.token }))
    .tUSD,
  "969993",
);
console.log(
  "Gateway rejection, asset-free signed cancellation and resumption passed",
);
const back = await api<Movement>(bankA, "/v1/me/transfers", {
  token: recipient.token,
  status: 202,
  body: {
    token: "tUSD",
    toAddress: a.address,
    amount: "7",
    requestId: requestId(),
  },
});
const returned = await confirmed(back, recipient);
assert.equal(returned.previous, resumed.next);
assert.equal(
  await client.readContract({
    address: contracts.ledgerForwarder,
    abi: ledgerForwarderAbi,
    functionName: "vaspChainHashes",
    args: [1],
  }),
  returned.next,
);
console.log(
  "ManagedCurrency signed debits share a VASP head across customers and currencies",
);
const stopPath = `/v1/admin/customers/${recipient.id}/suspend`;
const stopId = requestId();
const queued = await api<{ suspensionPending: boolean }>(bankA, stopPath, {
  body: { requestId: stopId },
  status: 202,
});
assert(queued.suspensionPending);
const denied = await api<{ error: { code: string } }>(
  bankA,
  "/v1/me/transfers",
  {
    token: recipient.token,
    body: { toAddress: a.address, amount: "1", token: "tUSD" },
    status: 409,
  },
);
assert.equal(denied.error.code, "ACCOUNT_SUSPENDED");
await waitFor(async () => {
  const state = await api<{ suspensionPending: boolean; suspended: boolean }>(
    bankA,
    "/v1/me",
    { token: recipient.token },
  );
  if (state.suspended && !state.suspensionPending) return true;
}, "Suspension did not settle");
const stopped = await api<{ txHash: Hex }>(bankA, stopPath, {
  body: { requestId: stopId },
  status: 200,
});
assert(stopped.txHash);
const reinstated = await api<{ suspended: boolean }>(
  bankA,
  `/v1/admin/customers/${recipient.id}/reinstate`,
  { method: "POST", status: 200 },
);
assert.equal(reinstated.suspended, false);
console.log(
  "Durable suspension, debit hold, idempotent retry and reinstatement passed",
);
await verifyExchangeTransfer(a, b);
const rawMint = await issuer.signTransaction({
  type: "eip1559",
  chainId: 202611,
  to: contracts.mockUsdc,
  nonce: await client.getTransactionCount({
    address: issuer.address,
    blockTag: "pending",
  }),
  gas: 120000n,
  maxFeePerGas: 1n,
  maxPriorityFeePerGas: 1n,
  data: encodeFunctionData({
    abi: managedCurrencyAbi,
    functionName: "mint",
    args: [a.address, 100n],
  }),
});
const mintHash = await client.sendRawTransaction({
  serializedTransaction: rawMint,
});
assert.equal(
  (
    await client.waitForTransactionReceipt({
      hash: mintHash,
      pollingInterval: 100,
      timeout: 10000,
    })
  ).status,
  "success",
);
await verifyExternal(a);
const proof = await api<{ txHash: Hex }>(
  "sequencer",
  `/v1/receipts/${tx.txHash}`,
);
assert.equal(proof.txHash, tx.txHash);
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
await api("auditor", "/v1/fifo/run", { method: "POST" });
await waitFor(async () => {
  const summary = await api<{
    vasps?: { vaspId: number; requestCount: number; status: string }[];
  }>("auditor", "/v1/intents/summary");
  if (
    summary.vasps?.length === 2 &&
    summary.vasps.every(
      (v) =>
        v.status === "verified" && v.requestCount >= (v.vaspId === 1 ? 6 : 2),
    )
  )
    return true;
}, "Auditor did not verify both VASPs’ requests");
const trace = await api<{ transfers: { txHash: Hex }[] }>(
  "auditor",
  `/v1/trace/${b.address}`,
);
assert(trace.transfers.some((row) => row.txHash === tx.txHash));
assert(!JSON.stringify(trace).includes("RaftPrivacyTest"));
const reason = `Settlement review ${randomUUID()}`;
const disclosure = await api<{ id: string; status: string }>(
  "auditor",
  "/v1/disclosures",
  {
    body: { address: b.address, reasonCategory: "SUPERVISORY_REVIEW", reason },
  },
);
assert.equal(disclosure.status, "pending");
const path = `/v1/disclosures/${disclosure.id}`;
assert.deepEqual(await api("auditor", path), disclosure);
const { requests } = await api<{
  requests: { id: string; status: string; reason: string }[];
}>(bankB, "/v1/admin/disclosure-requests");
const pending = requests.find(
  (row) => row.status === "pending" && row.reason === reason,
);
assert(pending);
await api(bankB, `/v1/admin/disclosure-requests/${pending.id}/approve`, {
  method: "POST",
});
const result = await api<{
  status: string;
  disclosure: { name: { primaryIdentifier: string } };
}>("auditor", path);
assert.equal(result.status, "approved");
assert.equal(result.disclosure.name.primaryIdentifier, "RaftPrivacyTest");
console.log(
  "Raft E2E: customer registration, KYC, issuance, deposit, inter-VASP transfer, Travel Rule, audit and disclosure passed",
);
