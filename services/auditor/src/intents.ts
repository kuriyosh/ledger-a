import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { Deployment } from "@ledgera/config";
import type { openDatabase } from "@ledgera/shared/db";
import {
  type AuditEntry,
  type Checkpoint,
  digest,
  intentRpc,
  signedIntent,
  validateCalls,
  verify,
  verifyIntent,
} from "@ledgera/shared/intent";
import { IntentBook } from "@ledgera/shared/intent-book";
import { hashReceiptDigest } from "@ledgera/shared/receipt";
import { simulateRelay } from "@ledgera/shared/revert";
import { logService, type serviceApp } from "@ledgera/shared/server";
import { sql } from "drizzle-orm";
import type { Hex } from "viem";
import type { z } from "zod";
import type { auditorEnv } from "./env.ts";
import { sequencerSource } from "./sources.ts";

type Page = {
  admitted?: number;
  entries: AuditEntry[];
  checkpoint: Checkpoint | null;
};
export async function auditIntents(
  app: ReturnType<typeof serviceApp>,
  db: Awaited<ReturnType<typeof openDatabase>>["db"],
  network: Pick<Deployment, "chainId" | "relay" | "receiptSigner">,
  env: z.infer<typeof auditorEnv>,
  signal: AbortSignal,
) {
  const rpc = intentRpc(env.SEQUENCER_URL);
  const receipts = sequencerSource(env.SEQUENCER_URL);
  const bankList = [
    { id: 1, url: env.VASP_A_URL, key: env.VASP_A_INTENT_AUDIT_KEY },
    { id: 2, url: env.VASP_B_URL, key: env.VASP_B_INTENT_AUDIT_KEY },
  ];
  let summary: object = { status: "unverified" };
  app.get("/v1/intents/summary", (c) => c.json(summary));
  async function observe(
    id: number,
    position: number,
    hash: Hex,
    proof: object,
  ) {
    const [previous] = (
      await db.execute<{ position: string; hash: Hex }>(
        sql`select position,hash from intent_heads where vasp_id=${id} order by position desc limit 1`,
      )
    ).rows;
    await db.execute(
      sql`insert into intent_heads(vasp_id,position,hash,proof) values (${id},${position},${hash},${JSON.stringify(proof)}) on conflict do nothing`,
    );
    if (previous)
      assert(
        Number(previous.position) < position ||
          (Number(previous.position) === position && previous.hash === hash),
        "Head rollback or fork",
      );
  }
  let book = new IntentBook(network);
  let through = 0;
  const verifiedRejections = new Set<Hex>();
  const accepted = new Map<number, Hex>();
  const pendingAnchors = new Map<Hex, Hex>();
  async function networkLog() {
    let page = await rpc<Page>(
      "ledgera_getIntentLog",
      book.records.length + 1,
      1000,
    );
    const head = page.checkpoint;
    assert(head);
    const proof = { ...head, admitted: page.admitted };
    await verify(
      network.receiptSigner,
      digest(network, "OpIntentCheckpoint", proof),
      head.signature,
    );
    await observe(0, head.position, head.recordHash, proof);
    const block = await rpc<{ number: Hex }>(
      "eth_getBlockByHash",
      head.blockHash,
      false,
    );

    assert(page.admitted !== undefined && Number.isSafeInteger(page.admitted));
    const admitted = page.admitted;
    const anchor = await rpc<{ hash: Hex }>(
      "eth_getBlockByNumber",
      block.number,
      false,
    );
    const finalized = await rpc<{ number: Hex }>(
      "eth_getBlockByNumber",
      "finalized",
      false,
    );
    assert(
      anchor.hash === head.blockHash &&
        Number(block.number) <= Number(finalized.number),
    );
    const newReceipts = new Map<number, Hex>();
    assert(through <= admitted);
    while (through < admitted) {
      const rows = await receipts.page(BigInt(through + 1), signal);
      assert(rows.length);
      for (const row of rows) {
        if (row.seq > BigInt(admitted)) break;
        assert.equal(row.seq, BigInt(++through));
        if (row.sender !== network.relay.gateway) continue;
        await verify(
          network.receiptSigner,
          hashReceiptDigest(
            {
              chainId: network.chainId,
              verifyingContract: network.receiptSigner,
            },
            row,
          ),
          row.signature,
        );
        newReceipts.set(through, row.rawTx);
      }
    }
    while (book.records.length < head.position) {
      assert(page.entries.length);
      const initialPosition = book.records.length;
      for (const entry of page.entries) {
        if (entry.position > head.position) break;
        const event = entry.event;
        const raw =
          event.kind === "accepted" ? newReceipts.get(event.seq) : undefined;
        if (event.kind === "expired" || event.kind === "rejected") {
          const anchor = await rpc<{ number: Hex; timestamp: Hex }>(
            "eth_getBlockByHash",
            event.proof.blockHash,
            false,
          );
          assert(anchor);
          if (BigInt(anchor.number) > BigInt(block.number))
            pendingAnchors.set(event.proof.blockHash, anchor.number);
          const canonical = await rpc<{ hash: Hex }>(
            "eth_getBlockByNumber",
            anchor.number,
            false,
          );
          assert.equal(canonical.hash, event.proof.blockHash);
          if (event.kind === "expired") {
            const state = book.states.get(event.proof.intentHash);
            assert(
              state &&
                event.proof.height === Number(anchor.number) &&
                Number(anchor.timestamp) > state.ack.intent.deadline,
            );
          }
        }
        await book.replay(entry, network.receiptSigner, raw);
        if (event.kind === "accepted") {
          assert(raw && !accepted.has(event.seq));
          accepted.set(event.seq, event.proof.intentHash);
          newReceipts.delete(event.seq);
        }
      }
      assert(book.records.length > initialPosition);
      if (book.records.length < head.position)
        page = await rpc<Page>(
          "ledgera_getIntentLog",
          book.records.length + 1,
          1000,
        );
    }
    assert.equal(newReceipts.size, 0);
    assert.equal(book.head().recordHash, head.recordHash);
    // 拒否・期限切れの根拠は署名済みチェックポイントの L1 確定高より先に進み得る。
    for (const [hash, number] of pendingAnchors) {
      if (BigInt(number) > BigInt(block.number)) continue;
      const canonical = await rpc<{ hash: Hex }>(
        "eth_getBlockByNumber",
        number,
        false,
      );
      assert.equal(canonical.hash, hash);
      pendingAnchors.delete(hash);
    }
    if (!pendingAnchors.size)
      await db.execute(
        sql`update intent_heads set verified=true, proof=${JSON.stringify(proof)}
            where vasp_id=0 and position=${head.position} and hash=${head.recordHash}`,
      );
    return head;
  }
  async function local({ id, url, key }: (typeof bankList)[number]) {
    assert(url && key);
    async function get(path: string) {
      const response = await fetch(
        new URL(`/vasp/v1/audit/intents${path}`, url),
        {
          headers: { Authorization: `Bearer ${key}` },
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        },
      );
      if (!response.ok) throw Error("Unavailable");
      return response.json();
    }
    const pending = [];
    const seen = new Set<Hex>();
    let after = "";
    for (;;) {
      const page = await get(after ? `?after=${after}` : "");
      assert(Array.isArray(page.entries) && page.entries.length <= 1000);
      for (const item of page.entries) {
        const row = signedIntent.parse(item);
        await verifyIntent(network, row);
        const { intent, intentHash } = row;
        assert(intent.vaspId === id && intent.requestId > after);
        after = intent.requestId;
        seen.add(intentHash);
        const state = book.get(intent);
        if (state) assert.equal(state.ack.intentHash, intentHash);
        if (
          (state?.result?.kind === "rejected" ||
            state?.result?.kind === "expired") &&
          pendingAnchors.has(state.result.proof.blockHash)
        ) {
          pending.push({
            requestId: intent.requestId,
            reason: "L1_FINALITY_PENDING",
            overdue: false,
          });
          continue;
        }
        if (
          state?.result?.kind === "rejected" &&
          !verifiedRejections.has(intentHash)
        ) {
          const { proof } = state.result;
          const evidence = await get(`/${intent.requestId}/rejection`);
          if (evidence.pending) {
            pending.push({
              requestId: intent.requestId,
              reason: "REJECTION_REPLAY_PENDING",
              overdue: false,
            });
            continue;
          }
          const { gas } = await validateCalls(network, {
            intent,
            input: evidence.input,
          });
          assert.equal(gas, proof.gasLimit);
          const reverted = await simulateRelay(
            rpc,
            network,
            evidence.input,
            gas,
            proof.blockHash,
          );
          assert.equal(reverted?.code, proof.errorCode);
          verifiedRejections.add(intentHash);
        }
        if (!state?.result) {
          const reason = !state
            ? "NOT_ACKNOWLEDGED"
            : state.denied
              ? "DENIED"
              : "NOT_SUBMITTED";
          const [observation] = (
            await db.execute<{ overdue: boolean }>(
              sql`insert into intent_pending(hash,vasp_id,reason) values (${intentHash},${id},${reason}) on conflict(hash) do update set reason=excluded.reason returning since<now()-${env.INCLUSION_DEADLINE_SEC}*interval '1 second' as overdue`,
            )
          ).rows;
          pending.push({
            requestId: intent.requestId,
            reason,
            overdue: observation.overdue,
          });
        } else
          await db.execute(
            sql`delete from intent_pending where hash=${intentHash}`,
          );
      }
      if (page.entries.length < 1000) break;
    }
    for (const [hash, state] of book.states) {
      if (state.ack.intent.vaspId === id)
        assert(seen.has(hash), "Missing acknowledged request");
    }
    const denied = book.records
      .filter(
        (e) =>
          e.event.kind === "denied" &&
          book.states.get(e.event.proof.intentHash)?.ack.intent.vaspId === id,
      )
      .map((e) => e.position);
    return {
      vaspId: id,
      requestCount: seen.size,
      status: denied.length
        ? "violations"
        : pending.length
          ? "pending"
          : "verified",
      pending,
      denied,
    };
  }
  while (!signal.aborted) {
    try {
      const head = await networkLog();
      const vasps = await Promise.all(
        bankList.map(async (bank) => {
          try {
            return await local(bank);
          } catch (error) {
            return {
              vaspId: bank.id,
              status:
                error instanceof assert.AssertionError
                  ? "inconsistent"
                  : "unverified",
            };
          }
        }),
      );
      summary = { position: head.position, blockHash: head.blockHash, vasps };
      if (
        vasps.some(
          (row) =>
            row.status !== "verified" &&
            (row.status !== "pending" ||
              ("pending" in row && row.pending.some((p) => p.overdue))),
        )
      )
        logService("auditor", "error", "Intent audit requires review", null, {
          vasps,
        });
    } catch {
      summary = { status: "unverified" };
      pendingAnchors.clear();
      book = new IntentBook(network);
      accepted.clear();
      verifiedRejections.clear();
      through = 0;
      if (!signal.aborted)
        logService("auditor", "error", "Intent checkpoint not verified", null);
    }
    await sleep(env.AUDIT_INTERVAL_SEC * 1000, undefined, { signal }).catch(
      () => {},
    );
  }
}
