import { fileURLToPath } from "node:url";
import { openDatabase } from "@ledgera/shared/db";
import {
  digest,
  type Event,
  recordHash,
  requestId,
  sign,
} from "@ledgera/shared/intent";
import { serviceApp } from "@ledgera/shared/server";
import { sql } from "drizzle-orm";
import { type Hex, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { expect, test, vi } from "vitest";
import {
  type AuditBlock,
  type AuditReceipt,
  auditJson,
  type Violation,
} from "../src/checks.ts";
import { AuditStore } from "../src/db/store.ts";
import { auditorEnv } from "../src/env.ts";
import { auditorApp } from "../src/http.ts";
import { auditIntents } from "../src/intents.ts";
import { createAuditRunner } from "../src/run.ts";

const connection = process.env.TEST_AUDITOR_DATABASE_URL;
const receipt: AuditReceipt = {
  seq: 1n,
  txHash: zeroHash,
  sender: "0x1111111111111111111111111111111111111111",
  entryHash: zeroHash,
  prevHash: zeroHash,
  signature: "0x",
  rawTx: "0x",
  receivedAtMs: 1_000n,
  forwardStatus: "forwarded",
  forwardError: null,
};
const canonicalHash: Hex = `0x${"a".repeat(64)}`;
const secondHash: Hex = `0x${"b".repeat(64)}`;
const block: AuditBlock = {
  number: 5n,
  hash: canonicalHash,
  parentHash: zeroHash,
  timestampMs: 123_000n,
  commitments: [],
  transactions: [],
};
const missing: Violation = {
  check: "C5",
  type: "NOT_INCLUDED",
  seqA: receipt.seq,
  block: block.number,
  txHash: receipt.txHash,
  detail: "missing at deadline",
  evidence: { receipt },
};

test.skipIf(!connection)(
  "persists findings, filters periods and rejects conflicting finalized history",
  async () => {
    if (!connection)
      throw new Error("Set a disposable TEST_AUDITOR_DATABASE_URL");
    const migrations = fileURLToPath(
      new URL("../src/db/migrations/", import.meta.url),
    );
    const database = await openDatabase(connection, "auditor", migrations);
    try {
      const store = new AuditStore(database.db);
      const initial = await store.inputs();
      expect(initial.state).toBeUndefined();
      const unreceipted: Violation = {
        check: "C6",
        type: "UNRECEIPTED_TX",
        block: block.number,
        txHash: canonicalHash,
        detail: "not in receipt log",
        evidence: {},
      };
      const saved = {
        blocks: [block],
        tip: block,
        lastSeq: 1n,
        reset: false,
        priorState: initial.state,
      };
      await store.persist({
        ...saved,
        snapshot: {
          entries: [{ receipt }],
          violations: [missing, unreceipted],
          exclusions: [],
          decisions: [],
        },
      });
      const app = auditorApp(new AuditStore(database.db), async () => {});
      async function summary(query: string) {
        const response = await app.request(`/v1/fifo/summary${query}`);
        expect(response.status).toBe(200);
        return response.json();
      }
      expect(await summary("")).toMatchObject({
        lastSeq: "1",
        lastBlock: "5",
        violations: 2,
      });
      expect(await summary("?fromSeq=2")).toMatchObject({
        violations: 1,
        checks: { C5: 0, C6: 1 },
      });
      expect(await summary("?fromBlock=6")).toMatchObject({
        violations: 1,
        checks: { C5: 1, C6: 0 },
      });
      expect(await summary("?fromSeq=2&fromBlock=6")).toMatchObject({
        violations: 0,
      });

      const persistent: Violation = {
        check: "C2",
        type: "BROKEN_CHAIN",
        seqA: 1n,
        detail: "conflicting sequencer receipt",
        evidence: {
          archived: receipt,
          observed: { ...receipt, signature: "0x11" },
        },
        observationId: "conflict-fixture",
      };
      const persisted = await store.inputs();
      expect(persisted.receipts).toEqual([receipt]);
      expect(persisted.blocks[0]?.hash).toBe(canonicalHash);
      const position = {
        block: 6n,
        blockHash: secondHash,
        index: 0,
        timestampMs: 125_000n,
      };
      const added = {
        ...block,
        number: 6n,
        parentHash: canonicalHash,
        hash: secondHash,
      };
      const priorFinding = (
        await store.listViolations({ fromSeq: 1n, fromBlock: 0n })
      )[0];
      await store.persist({
        ...saved,
        blocks: [added],
        tip: added,
        priorState: persisted.state,
        snapshot: {
          entries: [{ receipt, position }],
          violations: [
            { ...missing, evidence: { receipt, position } },
            unreceipted,
            persistent,
          ],
          exclusions: [],
          decisions: [],
        },
      });
      const late = (
        await store.listViolations({ fromSeq: 1n, fromBlock: 0n })
      )[0];
      expect(late.id).toBe(priorFinding.id);
      expect(late.detectedAt).toEqual(priorFinding.detectedAt);
      expect(late.evidence).toMatchObject({
        position: { block: "6", index: 0 },
      });

      const previousHash: Hex = `0x${"c".repeat(64)}`;
      const currentHash: Hex = `0x${"d".repeat(64)}`;
      let end = {
        ...added,
        number: 7n,
        hash: previousHash,
        parentHash: secondHash,
        timestampMs: 128_000n,
      };
      const source = {
        chainId: async () => 31337,
        tip: async () => end.number,
        blockHash: async (height: bigint) =>
          height === 6n ? secondHash : end.hash,
        blocks: async () => [end],
        policy: async () => ({
          commitDeadlineMs: 120_000n,
          chainId: 31337,
          verifyingContract: receipt.sender,
          receiptSigner: receipt.sender,
          genesisHash: zeroHash,
        }),
        readSender: async () => ({ active: true, balance: 1_000_000n }),
      };
      const reads = vi.fn(() => store.inputs());
      const checked = vi.fn(
        async (step: Parameters<AuditStore["persist"]>[0]) => {
          expect(step.priorState).toEqual((await store.inputs()).state);
          const state = await store.persist(step);
          const persisted = await store.inputs();
          expect(persisted.state).toEqual(state);
          expect(persisted.blocks.at(-1)?.hash).toBe(step.tip?.hash);
          expect(auditJson(persisted.receipts)).toEqual(
            auditJson(step.snapshot.entries.map((entry) => entry.receipt)),
          );
          expect(auditJson([...persisted.decisions])).toEqual(
            auditJson(
              step.snapshot.decisions.map((decision) => [
                decision.seq,
                decision,
              ]),
            ),
          );
          return state;
        },
      );
      const worker = createAuditRunner({
        source,
        sequencer: {
          head: async () => ({ seq: 1n, entryHash: receipt.entryHash }),
          page: async () => [receipt],
        },
        store: { inputs: reads, persist: checked },
        signal: new AbortController().signal,
        startBlock: 6n,
        intervalMs: 1000,
        inclusionDeadlineMs: 125_000n,
        timeToleranceMs: 5_000n,
      });
      await worker.run();
      await worker.run();
      end = { ...end, hash: currentHash };
      await expect(worker.run()).rejects.toThrow(
        "conflicts with finalized history",
      );
      expect(reads).toHaveBeenCalledTimes(1);
      expect(checked).toHaveBeenCalledTimes(2);
      expect((await store.inputs()).blocks.at(-1)?.hash).toBe(previousHash);
    } finally {
      await database.close();
    }
  },
);

test.skipIf(!connection)(
  "stores the checkpoint that finalized an expiry without a new intent record",
  async () => {
    if (!connection) throw Error("Missing test database");
    const signer = privateKeyToAccount(generatePrivateKey());
    const network = {
      chainId: 31337,
      receiptSigner: signer.address,
      relay: {
        gateway: signer.address,
        forwarder: signer.address,
        signers: { 1: signer.address },
        tokens: [],
        registry: signer.address,
        exchangeExecutor: signer.address,
        exchangeRegistry: signer.address,
        mockUsdc: signer.address,
        salt: zeroHash,
      },
    };
    const first = { number: "0x1", hash: zeroHash, timestamp: "0x10" };
    const anchor = {
      number: "0x2",
      hash: `0x${"a".repeat(64)}` as Hex,
      timestamp: "0x20",
    };
    const intent = {
      vaspId: 1,
      requestId: requestId(),
      sender: signer.address,
      payloadHash: zeroHash,
      deadline: 20,
    };
    const intentHash = digest(network, "RelayRequest", intent);
    const signed = {
      intent,
      intentHash,
      signature: await sign(signer, intentHash),
    };
    async function entry(position: number, event: Event) {
      const row = { position, event, recordHash: recordHash(position, event) };
      return {
        ...row,
        signature: await sign(signer, digest(network, "IntentRecord", row)),
      };
    }
    const ack = await entry(1, {
      kind: "ack",
      proof: {
        ...signed,
        ackSignature: await sign(
          signer,
          digest(network, "GatewayAck", { intentHash }),
        ),
      },
    });
    const expired = await entry(2, {
      kind: "expired",
      proof: { intentHash, height: 2, blockHash: anchor.hash },
    });
    async function checkpoint(blockHash: Hex) {
      const head = { position: 2, recordHash: expired.recordHash, blockHash };
      const signature = await sign(
        signer,
        digest(network, "OpIntentCheckpoint", { ...head, admitted: 0 }),
      );
      return { ...head, signature };
    }
    const before = await checkpoint(first.hash);
    const after = await checkpoint(anchor.hash);
    const env = auditorEnv.parse({
      DATABASE_URL: connection,
      DEPLOYMENTS_FILE: "test",
      SEQUENCER_URL: "http://sequencer",
      VASP_A_URL: "http://a",
      VASP_B_URL: "http://b",
      VASP_A_INTENT_AUDIT_KEY: zeroHash,
      VASP_B_INTENT_AUDIT_KEY: zeroHash,
    });
    const database = await openDatabase(
      connection,
      "auditor",
      fileURLToPath(new URL("../src/db/migrations/", import.meta.url)),
    );
    const stored = async () =>
      (await database.db.execute(sql`select verified, proof from intent_heads`))
        .rows;
    const controller = new AbortController();
    let initial: Awaited<ReturnType<typeof stored>> | undefined;
    let round = 0;
    vi.stubGlobal("fetch", async (url: URL, options: RequestInit) => {
      if (url.host !== "sequencer")
        return Response.json({ entries: url.host === "a" ? [signed] : [] });
      const { method, params } = JSON.parse(String(options.body));
      if (method === "ledgera_getIntentLog") {
        round++;
        if (round === 2) {
          initial = await stored();
          controller.abort();
        }
        return Response.json({
          result: {
            admitted: 0,
            entries: round === 1 ? [ack, expired] : [],
            checkpoint: round === 1 ? before : after,
          },
        });
      }
      const key = params[0];
      if (key === "finalized")
        return Response.json({ result: round === 1 ? first : anchor });
      return Response.json({
        result: key === first.hash || key === first.number ? first : anchor,
      });
    });
    try {
      await auditIntents(
        serviceApp("auditor"),
        database.db,
        network,
        { ...env, AUDIT_INTERVAL_SEC: 0 },
        controller.signal,
      );
      expect(initial).toEqual([
        { verified: false, proof: { ...before, admitted: 0 } },
      ]);
      expect(await stored()).toEqual([
        { verified: true, proof: { ...after, admitted: 0 } },
      ]);
    } finally {
      vi.unstubAllGlobals();
      await database.close();
    }
  },
);
