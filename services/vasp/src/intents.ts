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
import { logService, type serviceApp } from "@ledgera/shared/server";
import { sql } from "drizzle-orm";
import {
  type Hex,
  keccak256,
  type LocalAccount,
  stringToHex,
  zeroHash,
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
  network: Network,
  vaspId: number,
  signer: LocalAccount,
  url: string,
  key: string,
  sequencer: string,
) {
  assert.equal(network.relay.signers[vaspId], signer.address);
  const rpc = intentRpc(sequencer);
  async function head(tx: Db) {
    const [row] = (
      await tx.execute<{ body: RelayBody }>(
        sql`select body from intents order by seq desc limit 1`,
      )
    ).rows;
    return {
      vaspId,
      vaspSeq: row?.body.intent.vaspSeq ?? 0,
      intentHash: row?.body.intentHash ?? zeroHash,
    };
  }
  async function load(id: string, tx: Db = db) {
    return (
      await tx.execute<{ body: RelayBody }>(
        sql`select body from intents where id=${id}`,
      )
    ).rows[0]?.body;
  }
  async function append(
    id: string,
    firstNonce: string,
    input: Hex,
    sender: Hex,
    deadline: number,
    makerNonce?: string,
  ) {
    return db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(current_schema()||':intents'))`,
      );
      const existing = await load(id, tx);
      if (existing) return existing;
      const last = await head(tx);
      const intent = {
        vaspId,
        requestId: id,
        vaspSeq: last.vaspSeq + 1,
        prevHash: last.intentHash,
        sender,
        deadline,
        payloadHash: payloadHash(firstNonce, input, makerNonce),
      };
      const intentHash = digest(network, "VaspIntent", intent);
      const body = {
        intent,
        intentHash,
        signature: await sign(signer, intentHash),
        firstNonce,
        makerNonce,
        input,
      };
      await tx.execute(
        sql`insert into intents(seq,id,body) values (${intent.vaspSeq},${id},${JSON.stringify(body)})`,
      );
      return body;
    });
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
    await verify(
      network.relay.gateway,
      digest(network, "GatewayAck", state.ack),
      state.ack.ackSignature,
    );
    if (result.kind === "cancelled")
      await verify(
        signer.address,
        digest(network, "CancelIntent", result.proof),
        result.proof.signature,
      );
    if (result.kind === "rejected")
      await verify(
        network.relay.gateway,
        digest(network, "GatewayRejection", result.proof),
        result.proof.signature,
      );
    if (result.kind === "accepted")
      await verify(
        network.relay.gateway,
        digest(network, "GatewaySubmission", result.proof),
        result.proof.signature,
      );
    await db.execute(
      sql`insert into intent_results(id,result) values (${id},${JSON.stringify(result)}) on conflict do nothing`,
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
    nonce: bigint,
    makerNonce?: bigint,
  ) {
    const row = (
      await db.execute<{ id: string }>(
        sql`select id from requests where (resource=${resource} and kind in ('transfer','swap')) or id::text=${resource} limit 1`,
      )
    ).rows[0];
    assert(row);
    const first = Array.isArray(payload) ? payload[0] : payload;
    const body = await append(
      row.id,
      String(nonce),
      calldata(payload),
      first.from,
      first.deadline,
      makerNonce?.toString(),
    );
    return resolve(body);
  }
  async function resolve(body: RelayBody) {
    const result = await send(body).catch(() => undefined);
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
  async function cancel(id: string) {
    const body = await load(id);
    if (!body) throw new ServiceError("NOT_FOUND", "No intent", 404);
    const proof = { intentHash: body.intentHash, errorCode: "VASP_CANCELLED" };
    const response = await fetch(new URL("/v1/relays/cancel", url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...proof,
        signature: await sign(signer, digest(network, "CancelIntent", proof)),
      }),
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok)
      throw new ServiceError(
        "CANCEL_PENDING",
        "Unable to confirm cancellation",
        503,
      );
    return response.json();
  }
  async function poll(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        const [row] = (
          await db.execute<{ body: RelayBody }>(
            sql`select body from intents left join intent_results using(id) where result is null order by seq limit 1`,
          )
        ).rows;
        if (row) await send(row.body);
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
    app.get(`${root}/head`, async (c) => {
      const value = await head(db);
      return c.json({
        ...value,
        signature: await sign(signer, digest(network, "VaspIntentHead", value)),
      });
    });
    app.get(root, async (c) => {
      const seq = z.coerce.number().int().positive();
      const query = z
        .object({
          fromSeq: seq,
          throughSeq: seq,
          limit: seq.max(1000).default(100),
        })
        .safeParse(c.req.query());
      if (!query.success)
        throw new ServiceError("INVALID_RANGE", "Invalid range", 400);
      const { fromSeq, throughSeq, limit } = query.data;
      const rows = await db.execute(
        sql`select body->'intent' as intent,body->>'intentHash' as "intentHash",body->>'signature' as signature from intents where seq between ${fromSeq} and ${throughSeq} order by seq limit ${limit}`,
      );
      return c.json({ entries: rows.rows });
    });
    app.post("/v1/admin/intents/:id/cancel", async (c) =>
      c.json(await cancel(z.uuidv7().parse(c.req.param("id")))),
    );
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
  async function signingDeadline(sender: Hex, nonce: bigint, deadline: number) {
    // A rejection leaves the nonce unused. Signing identical bytes again would duplicate the payload hash.
    const { rows } = await db.execute<{
      deadline: number;
      result: IntentState["result"] | null;
    }>(
      sql`select (body->'intent'->>'deadline')::bigint as deadline,result from intents left join intent_results using(id) where body->'intent'->>'sender'=${sender} and body->>'firstNonce'=${String(nonce)} order by seq desc`,
    );
    const previous = rows[0];
    if (
      previous &&
      (!previous.result ||
        (previous.result.kind === "accepted" &&
          !(await finality(previous.result.proof.txHash))))
    )
      throw new ServiceError(
        "OPERATION_IN_PROGRESS",
        "Sender has an unresolved intent",
        409,
      );
    const used = new Set(rows.map((r) => Number(r.deadline)));
    while (used.has(deadline)) deadline--;
    return deadline;
  }
  return {
    forward,
    load,
    resolve,
    poll,
    routes,
    status,
    finality,
    signingDeadline,
  };
}
export type IntentStore = ReturnType<typeof intentStore>;
