import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import {
  calldata,
  digest,
  type ForwardPayload,
  type IntentState,
  intentRpc,
  type Network,
  payloadHash,
  type RelayBody,
  sign,
  verify,
} from "@ledgera/shared/intent";
import { hashReceiptDigest, hashReceiptEntry } from "@ledgera/shared/receipt";
import { logService, type serviceApp } from "@ledgera/shared/server";
import { sql } from "drizzle-orm";
import {
  type Address,
  type Hex,
  keccak256,
  type LocalAccount,
  parseTransaction,
  recoverTransactionAddress,
  stringToHex,
} from "viem";
import { z } from "zod";

type Database = Awaited<ReturnType<typeof openDatabase>>["db"];
type Db = Pick<Database, "execute">;
type RequestRow = {
  id: string;
  resource: string;
  kind: string;
  owner_id: string;
  fingerprint: string;
  outcome: { txHash: Hex | null; errorCode?: string } | null;
};
export async function claim(
  tx: Db,
  id: string,
  owner: string,
  kind: string,
  resource: string,
  command: unknown,
) {
  const fingerprint = keccak256(
    stringToHex(
      JSON.stringify(command, (_, v) =>
        typeof v === "bigint" ? String(v) : v,
      ),
    ),
  );
  const created = await tx.execute(
    sql`insert into requests(id,owner_id,kind,resource,fingerprint) values (${id},${owner},${kind},${resource},${fingerprint}) on conflict do nothing`,
  );
  if (created.rowCount) return;
  const [row] = (
    await tx.execute<RequestRow>(sql`select * from requests where id=${id}`)
  ).rows;
  if (
    !row ||
    row.owner_id !== owner ||
    row.kind !== kind ||
    row.fingerprint !== fingerprint
  )
    throw new ServiceError(
      "REQUEST_CONFLICT",
      "Request conflicts with an existing operation",
      409,
    );
  return row;
}
export function intentStore(
  db: Database,
  network: Network & { receiptSigner: Address },
  vaspId: number,
  signer: LocalAccount,
  url: string,
  key: string,
  sequencer: string,
) {
  assert.equal(network.relay.signers[vaspId], signer.address);
  const rpc = intentRpc(sequencer);
  async function load(id: string, tx: Db = db) {
    return (
      await tx.execute<{ body: RelayBody }>(
        sql`select body from intents where id=${id}`,
      )
    ).rows[0]?.body;
  }
  async function prepare(
    tx: Db,
    id: string,
    payload: ForwardPayload | ForwardPayload[],
  ) {
    const { from: sender, deadline } = Array.isArray(payload)
      ? payload[0]
      : payload;
    const input = calldata(payload);
    await tx.execute(sql`select id from requests where id=${id} for update`);
    const existing = await load(id, tx);
    if (existing) {
      assert.equal(
        existing.input,
        input,
        "Request ID has different signed calldata",
      );
      return existing;
    }
    const intent = {
      vaspId,
      requestId: id,
      sender,
      deadline,
      payloadHash: payloadHash(input),
    };
    const intentHash = digest(network, "RelayRequest", intent);
    const body = {
      intent,
      intentHash,
      signature: await sign(signer, intentHash),
      input,
    };
    await tx.execute(
      sql`insert into intents(id,body) values (${id},${JSON.stringify(body)})`,
    );
    await tx.execute(sql`insert into transfer_audit(request_id,stage,evidence)
        select id,'SUBMITTED',body from intents join requests using(id)
        where id=${id} and kind in ('transfer','cancel','swap','terms')`);
    return body;
  }
  async function deliver(body: RelayBody) {
    const { intentHash, intent } = body;
    const id = intent.requestId;
    let state: IntentState | null = null;
    try {
      const response = await fetch(new URL("/v1/relays", url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(4000),
      });
      if (response.ok || response.status === 422)
        state = (await response.json()).state;
    } catch {}
    if (!state?.result)
      state = (
        await rpc<{ state: IntentState | null }>("ledgera_getIntent", {
          intentHash,
        })
      ).state;
    if (!state?.result) return;
    const { result } = state;
    assert.equal(result.proof.intentHash, intentHash);
    assert.equal(state.ack.intentHash, intentHash);
    assert.deepEqual(state.ack.intent, intent);
    await verify(
      network.relay.gateway,
      digest(network, "GatewayAck", state.ack),
      state.ack.ackSignature,
    );
    if (result.kind === "rejected")
      await verify(
        network.relay.gateway,
        digest(network, "GatewayRejection", result.proof),
        result.proof.signature,
      );
    let receipt:
      | {
          seq: string;
          txHash: Hex;
          sender: Address;
          rawTx: `0x02${string}`;
          prevHash: Hex;
          receivedAtMs: string;
          entryHash: Hex;
          signature: Hex;
        }
      | undefined;
    if (result.kind === "accepted") {
      await verify(
        network.relay.gateway,
        digest(network, "GatewaySubmission", result.proof),
        result.proof.signature,
      );
      receipt = await rpc<NonNullable<typeof receipt>>(
        "ledgera_getReceipt",
        result.proof.txHash,
      );
      assert.equal(receipt.txHash, result.proof.txHash);
      assert.equal(receipt.seq, String(result.seq));
      assert.equal(receipt.sender, network.relay.gateway);
      assert.equal(keccak256(receipt.rawTx), receipt.txHash);
      const transaction = parseTransaction(receipt.rawTx);
      assert.equal(transaction.chainId, network.chainId);
      assert.equal(
        transaction.to?.toLowerCase(),
        network.relay.forwarder.toLowerCase(),
      );
      assert.equal(transaction.data, body.input);
      assert.equal(
        await recoverTransactionAddress({
          serializedTransaction: receipt.rawTx,
        }),
        receipt.sender,
      );
      const fields = {
        ...receipt,
        seq: BigInt(receipt.seq),
        receivedAtMs: BigInt(receipt.receivedAtMs),
      };
      assert.equal(hashReceiptEntry(fields), receipt.entryHash);
      await verify(
        network.receiptSigner,
        hashReceiptDigest(
          {
            chainId: network.chainId,
            verifyingContract: network.receiptSigner,
          },
          fields,
        ),
        receipt.signature,
      );
    }
    await db.execute(
      sql`insert into intent_results(id,result,ack,receipt) values (${id},${JSON.stringify(result)},${JSON.stringify(state.ack)},${receipt ? JSON.stringify(receipt) : null}) on conflict do nothing`,
    );
    return result;
  }
  const active = new Map<Hex, ReturnType<typeof deliver>>();
  async function send(body: RelayBody) {
    const hash = body.intentHash;
    const pending = active.get(hash);
    if (pending) return pending;
    const job = deliver(body).finally(() => active.delete(hash));
    active.set(hash, job);
    return job;
  }
  async function forward(
    payload: ForwardPayload | ForwardPayload[],
    resource: string,
  ) {
    const row = (
      await db.execute<{ id: string }>(
        sql`select id from requests where (resource=${resource} and kind in ('transfer','swap')) or id::text=${resource} limit 1`,
      )
    ).rows[0];
    assert(row);
    const body = await db.transaction((tx) => prepare(tx, row.id, payload));
    return resolve(body);
  }
  async function resolve(body: RelayBody) {
    const [saved] = (
      await db.execute<{ result: IntentState["result"] }>(
        sql`select result from intent_results where id=${body.intent.requestId}`,
      )
    ).rows;
    const result = saved?.result ?? (await send(body).catch(() => undefined));
    if (!result) return { status: "unavailable" } as const;
    if (result.kind === "accepted")
      return {
        status: "accepted",
        txHash: result.proof.txHash,
        seq: BigInt(result.seq),
      } as const;
    return {
      status: "rejected",
      code:
        result.kind === "expired"
          ? "FORWARD_REQUEST_EXPIRED"
          : result.proof.errorCode,
    } as const;
  }
  async function settleExclusive(body: RelayBody, timeout = 0) {
    const result = await resolve(body);
    if (result.status === "unavailable") return result;
    const receipt =
      result.status === "accepted"
        ? await finality(result.txHash, timeout)
        : null;
    if (result.status === "accepted" && !receipt)
      return { status: "unavailable" } as const;
    await db.execute(
      sql`update vasp_chain set exclusive_request=null where exclusive_request=${body.intent.requestId}`,
    );
    return result.status === "rejected" ? result : { ...result, receipt };
  }
  async function poll(signal: AbortSignal) {
    let cursor = "00000000-0000-0000-0000-000000000000";
    while (!signal.aborted) {
      try {
        const { rows } = await db.execute<{ body: RelayBody }>(
          sql`select body from intents left join intent_results using(id) where result is null and id > ${cursor} order by id limit 16`,
        );
        cursor =
          rows.length === 16
            ? rows[15].body.intent.requestId
            : "00000000-0000-0000-0000-000000000000";
        await Promise.allSettled(rows.map((row) => send(row.body)));
        const [pending] = (
          await db.execute<{ body: RelayBody }>(sql`
          select body from vasp_chain join intents on id=exclusive_request
          join intent_results using(id)`)
        ).rows;
        if (pending) await settleExclusive(pending.body);
      } catch {
        logService("vasp", "error", "Intent delivery pending", null);
      }
      await sleep(300);
    }
  }
  function routes(app: ReturnType<typeof serviceApp>, auditKey: string) {
    const root = "/vasp/v1/audit/intents";
    app.use(`${root}*`, async (c, next) => {
      if (c.req.header("Authorization") !== `Bearer ${auditKey}`)
        throw new ServiceError("UNAUTHORIZED", "Audit key required", 401);
      await next();
    });
    app.get(root, async (c) => {
      const query = z
        .object({ after: z.uuidv7().optional() })
        .safeParse(c.req.query());
      if (!query.success)
        throw new ServiceError("INVALID_RANGE", "Invalid cursor", 400);
      const { after } = query.data;
      const rows = await db.execute(
        sql`select body->'intent' as intent,body->>'intentHash' as "intentHash",body->>'signature' as signature from intents ${after ? sql`where id > ${after}` : sql``} order by id limit 1000`,
      );
      return c.json({ entries: rows.rows });
    });
  }
  async function status(owner: string, id: string) {
    const [row] = (
      await db.execute<RequestRow>(
        sql`select * from requests where owner_id=${owner} and id=${id}`,
      )
    ).rows;
    if (!row) throw new ServiceError("NOT_FOUND", "No request", 404);
    return row;
  }
  const finality = (hash: Hex, timeout = 0) =>
    rpc<{
      excluded?: string;
      status: Hex;
      blockHash: Hex;
      blockNumber: Hex;
    } | null>("ledgera_waitForFinality", hash, timeout);
  return {
    forward,
    prepare,
    settleExclusive,
    load,
    resolve,
    poll,
    routes,
    status,
    finality,
  };
}
export type IntentStore = ReturnType<typeof intentStore>;
