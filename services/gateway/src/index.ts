import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  atomicSwapAbi,
  kycRegistryAbi,
  ledgerForwarderAbi,
  ledgerTokenAbi,
} from "@ledgera/abis";
import { readDeployment } from "@ledgera/config";
import { databaseUrl, openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import {
  cancellation,
  digest,
  type IntentState,
  intentRpc,
  type RelayBody,
  RpcFailure,
  relayBody,
  sign,
  validateCalls,
  verifyIntent,
} from "@ledgera/shared/intent";
import {
  logService,
  serverEnv,
  serviceApp,
  startService,
} from "@ledgera/shared/server";
import { sql } from "drizzle-orm";
import {
  createPublicClient,
  decodeErrorResult,
  type Hex,
  http,
  keccak256,
  toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";

const env = serverEnv
  .extend({
    DEPLOYMENTS_FILE: z.string(),
    DATABASE_URL: databaseUrl,
    SEQUENCER_URL: z.url(),
    GATEWAY_PRIVATE_KEY: z.string().regex(/^0x[0-9a-f]{64}$/),
    VASP_A_GATEWAY_KEY: z.string().min(32),
    VASP_B_GATEWAY_KEY: z.string().min(32),
    DAILY_COUNT: z.coerce.number().int().positive().default(10000000),
    DAILY_WEI: z.coerce.bigint().positive().default(100000000000000n),
  })
  .parse(process.env);
const network = await readDeployment(env.DEPLOYMENTS_FILE);
const account = privateKeyToAccount(env.GATEWAY_PRIVATE_KEY as Hex);
const payer = account.address;
assert.equal(network.relay.gateway, payer);
const rpc = intentRpc(env.SEQUENCER_URL);
const client = createPublicClient({
  transport: http(env.SEQUENCER_URL, { retryCount: 0 }),
  cacheTime: 0,
});
assert.equal(await client.getChainId(), network.chainId);
const database = await openDatabase(
  env.DATABASE_URL,
  "gateway",
  fileURLToPath(new URL("./migrations/", import.meta.url)),
);
const { db } = database;
const app = serviceApp("gateway");
const keys = new Map<number, string>([
  [network.vasps.a, env.VASP_A_GATEWAY_KEY],
  [network.vasps.b, env.VASP_B_GATEWAY_KEY],
]);
assert.notEqual(env.VASP_A_GATEWAY_KEY, env.VASP_B_GATEWAY_KEY);
function authenticate(header: string | undefined, id: number) {
  const key = keys.get(id);
  if (!key || header !== `Bearer ${key}`)
    throw new ServiceError("UNAUTHORIZED", "Invalid VASP", 401);
}
function reason(data?: Hex) {
  if (data)
    try {
      const { errorName } = decodeErrorResult({
        abi: [
          ...ledgerTokenAbi,
          ...kycRegistryAbi,
          ...atomicSwapAbi,
          ...ledgerForwarderAbi,
        ],
        data,
      });
      switch (errorName) {
        case "ERC20InsufficientBalance":
          return "INSUFFICIENT_BALANCE";
        case "InsufficientUnfrozenBalance":
          return "INSUFFICIENT_AVAILABLE_BALANCE";
        case "AccountFrozen":
          return "ACCOUNT_FROZEN";
        case "AccountNotEligible":
        case "SignerNotAllowed":
          return "ACCOUNT_NOT_ELIGIBLE";
        case "TravelRuleRequired":
          return "TRAVEL_RULE_REQUIRED";
        case "QuoteExpired":
          return "QUOTE_EXPIRED";
        case "ERC2771ForwarderInvalidSigner":
          return "INVALID_NONCE";
      }
    } catch {}
  return "EXECUTION_REVERTED";
}
type Signed = {
  intentHash: Hex;
  firstNonce: string;
  makerNonce?: string;
  rawTx: Hex;
  signature: Hex;
};
type Lookup = {
  state: IntentState | null;
  expectedVaspSeq: number;
  nextVaspSeq: number;
};
async function lookup(intentHash: Hex, vaspId?: number) {
  return rpc<Lookup>("ledgera_getIntent", { intentHash, vaspId });
}
async function finish(state: IntentState) {
  const hash = state.ack.intentHash;
  const result = state.result;
  if (!result) return { state };
  if (result.kind !== "accepted") {
    await db.execute(
      sql`update relays set cost=0,result=${JSON.stringify(result)} where hash=${hash} and cost is null`,
    );
    return { state };
  }
  const receipt = await rpc<{ txHash: Hex; seq: string }>(
    "ledgera_getReceipt",
    result.proof.txHash,
  );
  assert(
    receipt &&
      receipt.txHash === result.proof.txHash &&
      Number(receipt.seq) === result.seq,
  );
  await db.execute(
    sql`update relays set receipt=${JSON.stringify(receipt)} where hash=${hash} and receipt is null`,
  );
  return { state, receipt };
}
async function submit(signed: Signed) {
  const { intentHash } = signed;
  const previous = await lookup(intentHash);
  if (previous.state?.result) return finish(previous.state);
  try {
    return await finish(await rpc<IntentState>("ledgera_submitIntent", signed));
  } catch (error) {
    if (error instanceof RpcFailure && error.code === -32000) {
      const { state } = await lookup(intentHash);
      if (state?.result) return finish(state);
      if (state?.denied?.proof.txHash === keccak256(signed.rawTx))
        await db.execute(
          sql`update relays set submission=null,nonce=null where hash=${intentHash} and receipt is null`,
        );
    }
    throw error;
  }
}
let payerTail = Promise.resolve();
function withPayer(work: () => Promise<void>) {
  const next = payerTail.then(() => database.exclusive("payer", work));
  payerTail = next.catch(() => {});
  return next;
}
async function recover() {
  const { rows } = await db.execute<{ submission: Signed }>(
    sql`select submission from relays where submission is not null and receipt is null and cost is null`,
  );
  if (rows[0]) await submit(rows[0].submission);
}
async function reserve(body: RelayBody, gas: number) {
  const { intentHash, intent } = body;
  const { vaspId, requestId } = intent;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${vaspId})`);
    const result = await tx.execute(
      sql`insert into relays(hash,vasp_id,request_id,payer,reserved) select ${intentHash},${vaspId},${requestId},${payer},${gas} from relays where vasp_id=${vaspId} and (cost is null or created_at>=date_trunc('day',now())) having count(*)<${env.DAILY_COUNT} and coalesce(sum(coalesce(cost,reserved)),0)+${gas}<=${String(env.DAILY_WEI)} on conflict do nothing returning hash`,
    );
    return (
      !!result.rowCount ||
      !!(
        await tx.execute(sql`select hash from relays where hash=${intentHash}`)
      ).rowCount
    );
  });
}
async function processRelay(body: RelayBody) {
  const { intentHash, intent, signature, input, firstNonce } = body;
  const {
    state: old,
    expectedVaspSeq,
    nextVaspSeq,
  } = await lookup(intentHash, intent.vaspId);
  if (!old && intent.vaspSeq !== expectedVaspSeq)
    throw new ServiceError("SEQUENCE_GAP", "Unexpected sequence", 409, {
      expectedVaspSeq,
    });
  let gas: number;
  try {
    await verifyIntent(network, body);
    const policy = await validateCalls(network, body);
    assert(policy.role !== "swap" || body.makerNonce !== undefined);
    gas = policy.gas;
  } catch {
    throw new ServiceError("INVALID_INTENT", "Invalid relay", 400);
  }
  const state =
    old ??
    (await rpc<IntentState>("ledgera_ackIntent", {
      intent,
      intentHash,
      signature,
      ackSignature: await sign(
        account,
        digest(network, "GatewayAck", { intentHash }),
      ),
    }));
  if (state.result) return finish(state);
  if (intent.vaspSeq !== nextVaspSeq) return { state };
  const block = await client.getBlock({ blockTag: "finalized" });
  if (block.timestamp > BigInt(intent.deadline))
    return finish(
      await rpc<IntentState>("ledgera_expireIntent", { intentHash }),
    );
  const owner = await client.readContract({
    address: network.relay.registry,
    abi: kycRegistryAbi,
    functionName: "getAccount",
    args: [intent.sender],
    blockHash: block.hash,
  });
  if (owner.vaspId !== intent.vaspId)
    throw new ServiceError("INVALID_SENDER", "Wrong VASP", 403);
  if (!(await reserve(body, gas))) return { state };
  const to = network.relay.forwarder;
  try {
    await rpc(
      "eth_call",
      { from: payer, to, gas: toHex(gas), value: "0x0", data: input },
      { blockHash: block.hash },
    );
  } catch (error) {
    if (!(error instanceof RpcFailure && error.code === 3)) throw error;
    const proof = {
      intentHash,
      blockHash: block.hash,
      gasLimit: gas,
      errorCode: reason(error.data),
    };
    return finish(
      await rpc<IntentState>("ledgera_rejectIntent", {
        ...proof,
        signature: await sign(
          account,
          digest(network, "GatewayRejection", proof),
        ),
      }),
    );
  }
  let response: Awaited<ReturnType<typeof finish>> = { state };
  await withPayer(async () => {
    await recover();
    const current = await lookup(intentHash);
    if (current.state?.result) {
      response = await finish(current.state);
      return;
    }
    const nonce = await client.getTransactionCount({
      address: payer,
      blockTag: "pending",
    });
    const rawTx = await account.signTransaction({
      type: "eip1559",
      chainId: network.chainId,
      to,
      gas: BigInt(gas),
      data: input,
      nonce,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
    });
    const signed = {
      intentHash,
      firstNonce,
      makerNonce: body.makerNonce,
      rawTx,
      signature: await sign(
        account,
        digest(network, "GatewaySubmission", {
          intentHash,
          txHash: keccak256(rawTx),
        }),
      ),
    };
    const saved = await db.execute(
      sql`update relays set nonce=${nonce},submission=${JSON.stringify(signed)} where hash=${intentHash} and submission is null and cost is null`,
    );
    assert.equal(saved.rowCount, 1);
    response = await submit(signed);
  });
  return response;
}
app.post("/v1/relays", async (c) => {
  const body = relayBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success)
    throw new ServiceError("BAD_REQUEST", "Invalid relay", 400);
  authenticate(c.req.header("Authorization"), body.data.intent.vaspId);
  const response = await processRelay(body.data).catch((error) => {
    logService("gateway", "error", "Relay pending", null, {
      errorName: error.name,
      code: error.cause?.code ?? error.code,
      reason: error instanceof RpcFailure ? error.message : undefined,
      location: error.stack
        ?.split("\n")
        .find((s: string) => s.includes("src/index.ts"))
        ?.trim(),
    });
    throw error;
  });
  const result = response.state.result;
  return c.json(
    response,
    !result ? 202 : result.kind === "accepted" ? 200 : 422,
  );
});
app.post("/v1/relays/cancel", async (c) => {
  const proof = cancellation.parse(await c.req.json());
  const { state } = await lookup(proof.intentHash);
  if (!state) throw new ServiceError("UNKNOWN_INTENT", "Not found", 404);
  authenticate(c.req.header("Authorization"), state.ack.intent.vaspId);
  return c.json(
    await finish(await rpc<IntentState>("ledgera_cancelIntent", proof)),
  );
});
const stop = new AbortController();
async function reconcile() {
  while (!stop.signal.aborted) {
    try {
      await withPayer(recover);
      const { rows } = await db.execute<{
        hash: Hex;
        receipt: { txHash: Hex } | null;
      }>(
        sql`select hash,receipt from relays where cost is null order by created_at limit 200`,
      );
      for (const { hash, receipt } of rows) {
        if (!receipt) {
          const { state } = await lookup(hash);
          if (state?.result) await finish(state);
          continue;
        }
        const result = await rpc<{
          excluded?: string;
          gasUsed: Hex;
          effectiveGasPrice: Hex;
        } | null>("ledgera_waitForFinality", receipt.txHash, 0);
        if (!result) continue;
        const cost = result.excluded
          ? 0n
          : BigInt(result.gasUsed) * BigInt(result.effectiveGasPrice);
        await db.execute(
          sql`update relays set cost=${String(cost)},result=${JSON.stringify(result)} where hash=${hash} and cost is null`,
        );
      }
    } catch (error) {
      logService("gateway", "error", "Reconciliation pending", null, {
        errorName: (error as Error).name,
      });
    }
    await sleep(500);
  }
}
const loop = reconcile();
startService(app, env, {
  onShutdown: () => stop.abort(),
  onClose: async () => {
    await loop;
    await database.close();
  },
});
