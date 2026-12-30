import assert from "node:assert/strict";
import {
  type Address,
  decodeFunctionResult,
  encodeFunctionData,
  type Hex,
  keccak256,
  type LocalAccount,
  parseTransaction,
  recoverAddress,
  recoverTransactionAddress,
  serializeTransaction,
} from "viem";
import {
  kycRegistryAbi,
  ledgerForwarderAbi,
} from "../../packages/abis/src/index.ts";
import {
  type AuditEntry,
  ack,
  digest,
  type Event,
  type RelayConfig,
  recordHash,
  rejection,
  sign,
  submission,
  verify,
} from "../../packages/shared/src/intent.ts";
import { IntentBook } from "../../packages/shared/src/intent-book.ts";
import {
  hashReceiptDigest,
  hashReceiptEntry,
  receiptGenesisHash,
  signReceipt,
} from "../../packages/shared/src/receipt.ts";
import { settlement } from "../../packages/shared/src/settlement.ts";
import { Journal } from "./journal.ts";
import { type OpConfig, OpUnavailable, openOp, RpcError } from "./op.ts";

export type Submission = { raw: Hex; receivedAtMs: number };
export type Admission = Submission & {
  seq: number;
  txHash: Hex;
  sender: Address;
  prevHash: Hex;
  entryHash: Hex;
  signature: Hex;
};
type RecordEntry = { admissions: Admission[]; audit?: AuditEntry };
export type Options = {
  op: OpConfig;
  chainId: number;
  gasLimit: number;
  registry: Address;
  relay: RelayConfig;
};
type Outcome = Admission | { error: string };

export class InvalidRequest extends Error {}

export async function openSequencer(
  databaseUrl: string,
  relayers: Address[],
  signer: LocalAccount,
  options: Options,
) {
  let stopped = false;
  const journal = new Journal<RecordEntry>(databaseUrl, (error) => {
    console.error("Admission database disconnected:", error.message);
    stopped = true;
  });
  const { chainId, gasLimit, registry, relay } = options;
  const op = await openOp(options.op, chainId, registry, signer);
  const domain = { chainId, verifyingContract: signer.address };
  const book = new IntentBook({ chainId, relay });
  const genesisHash = receiptGenesisHash(domain);
  const entries: Admission[] = [];
  const lookup = new Map<Hex, Admission>();
  const positions = new Map<Hex, { height: number; index: number }>();
  const nonces = new Map<Address, number>();
  const reserved = new Map<Address, bigint>();
  let through = 0;
  const head = () => entries.at(-1)?.entryHash ?? genesisHash;
  const pending = () => entries.length - through;
  async function validate(
    input: Submission,
    expected: Map<Address, number>,
    funds: Map<Address, bigint>,
    replay?: Admission,
    intent = false,
  ) {
    const raw = input.raw;
    if (!/^0x02(?:[\da-f]{2})+$/i.test(raw) || raw.length > 250_000)
      throw new InvalidRequest("INVALID_TX");
    const txHash = keccak256(raw);
    if (lookup.has(txHash)) throw new InvalidRequest("DUPLICATE_TX");
    let tx: ReturnType<typeof parseTransaction>;
    let sender: Address;
    try {
      tx = parseTransaction(raw);
      if (
        tx.type !== "eip1559" ||
        !tx.r ||
        !tx.s ||
        tx.yParity === undefined ||
        BigInt(tx.s) >
          0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n ||
        serializeTransaction(tx, { r: tx.r, s: tx.s, yParity: tx.yParity }) !==
          raw.toLowerCase()
      )
        throw new Error();
      sender = await recoverTransactionAddress({
        serializedTransaction: raw as `0x02${string}`,
      });
    } catch {
      throw new InvalidRequest("INVALID_TX");
    }
    if (tx.chainId !== chainId) throw new InvalidRequest("WRONG_CHAIN_ID");
    if (
      tx.gas === undefined ||
      tx.gas < 21000n ||
      !Number.isSafeInteger(tx.nonce) ||
      tx.nonce === undefined
    )
      throw new InvalidRequest("INVALID_TX");
    if (tx.gas > BigInt(gasLimit))
      throw new InvalidRequest("GAS_LIMIT_TOO_HIGH");
    if (
      (tx.maxFeePerGas ?? 0n) >= 1n << 128n ||
      (tx.maxPriorityFeePerGas ?? 0n) > (tx.maxFeePerGas ?? 0n)
    )
      throw new InvalidRequest("MAX_FEE_TOO_LOW");
    const nonce = expected.get(sender) ?? 0;
    if (tx.nonce !== nonce)
      throw new InvalidRequest(
        tx.nonce < nonce ? "NONCE_TOO_LOW" : "NONCE_GAP",
      );
    if (
      !intent &&
      (sender === options.relay.gateway ||
        tx.to?.toLowerCase() === options.relay.forwarder.toLowerCase())
    )
      throw new InvalidRequest("INTENT_REQUIRED");
    if (!relayers.includes(sender))
      throw new InvalidRequest("SENDER_NOT_ALLOWED");
    const total =
      (funds.get(sender) ?? 0n) +
      tx.gas * (tx.maxFeePerGas ?? 0n) +
      (tx.value ?? 0n);
    if (!replay) {
      const error = await op.admissionError(sender, tx, total);
      if (error) throw new InvalidRequest(error);
    }
    funds.set(sender, total);
    expected.set(sender, nonce + 1);
    return { sender, txHash };
  }

  async function admit(
    inputs: Submission[],
    replay?: Admission[],
    audit?: AuditEntry,
  ) {
    if (!replay && pending()) throw new InvalidRequest("OP_INCLUSION_PENDING");
    const admissions: Admission[] = [];
    const outcomes: Outcome[] = [];
    const next = new Map(nonces);
    const funds = new Map(reserved);
    let prevHash = head();
    let time = entries.at(-1)?.receivedAtMs ?? 0;
    for (const [index, input] of inputs.entries()) {
      let tx: Awaited<ReturnType<typeof validate>>;
      try {
        tx = await validate(
          input,
          next,
          funds,
          replay?.[index],
          audit?.event.kind === "accepted",
        );
      } catch (error) {
        if (replay || !(error instanceof InvalidRequest)) throw error;
        outcomes.push({ error: error.message });
        continue;
      }
      time = Math.max(time, input.receivedAtMs);
      const seq = entries.length + admissions.length + 1;
      const receipt = {
        ...tx,
        seq: BigInt(seq),
        receivedAtMs: BigInt(time),
        prevHash,
      };
      const signature = replay
        ? replay[index].signature
        : await signReceipt(signer, domain, receipt);
      assert(signature, "Missing receipt signature");
      if (replay)
        assert.equal(
          await recoverAddress({
            hash: hashReceiptDigest(domain, receipt),
            signature,
          }),
          domain.verifyingContract,
          "Invalid receipt signature",
        );
      const entryHash = hashReceiptEntry(receipt);
      const entry = {
        ...tx,
        seq,
        receivedAtMs: time,
        prevHash,
        raw: input.raw,
        entryHash,
        signature,
      };
      admissions.push(entry);
      outcomes.push(entry);
      prevHash = entryHash;
    }
    if (replay) assert.deepEqual(admissions, replay);
    else if (admissions.length) {
      await journal.append({ admissions, audit });
      if (audit) book.apply(audit);
    }
    for (const entry of admissions) {
      entries.push(entry);
      lookup.set(entry.txHash, entry);
      nonces.set(entry.sender, next.get(entry.sender) as number);
      reserved.set(entry.sender, funds.get(entry.sender) ?? 0n);
    }
    return outcomes;
  }

  async function signedRecord(event: Event): Promise<AuditEntry> {
    const head = book.head();
    const position = head.position + 1;
    const entry = {
      position,
      event,
      recordHash: recordHash(position, event),
    };
    return {
      ...entry,
      signature: await sign(
        signer,
        digest(book.network, "IntentRecord", entry),
      ),
    };
  }
  async function appendEvent(event: Event) {
    const audit = await signedRecord(event);
    await journal.append({ admissions: [], audit });
    book.apply(audit);
    if (event.kind === "rejected" || event.kind === "expired") {
      pendingAnchors.add(event);
      checkedHead = undefined;
    }
  }
  type Anchored = Extract<Event, { kind: "rejected" | "expired" }>;
  const pendingAnchors = new Set<Anchored>();
  let conflict: Hex | undefined;
  let checkedHead: Hex | undefined;

  async function evidence(event: Anchored) {
    const { blockHash } = event.proof;
    const anchor = await op.request<{ number: Hex; timestamp: Hex } | null>(
      "eth_getBlockByHash",
      blockHash,
      false,
    );
    if (!anchor || (await op.block(anchor.number))?.hash !== blockHash) return;
    if (event.kind === "expired") {
      const state = book.states.get(event.proof.intentHash);
      assert(
        state &&
          event.proof.height === Number(anchor.number) &&
          Number(anchor.timestamp) > state.ack.intent.deadline,
      );
    }
    return Number(anchor.number);
  }

  // 署名済みの履歴は再編成でも書き換えず、根拠を再確認できるまで新規受付を止める。
  async function reconcileEvidence() {
    if (!pendingAnchors.size) return;
    const latest = await op.block(settlement.blockTag);
    if (latest.hash === checkedHead && !conflict) return;
    const finalized = await op.block("finalized");
    for (const event of pendingAnchors) {
      const height = await evidence(event);
      if (height === undefined || height > Number(latest.number)) {
        if (conflict !== event.proof.blockHash)
          console.error(
            "Admission paused: noncanonical intent evidence",
            event.proof.blockHash,
          );
        conflict = event.proof.blockHash;
        return;
      }
      if (height <= Number(finalized.number)) pendingAnchors.delete(event);
    }
    checkedHead = latest.hash;
    conflict = undefined;
  }

  async function changeIntent(method: string, input: unknown) {
    const n = book.network;
    let event: Event, raw: Hex | undefined;
    try {
      if (method === "ledgera_ackIntent") {
        const proof = ack.parse(input);
        const existing = book.states.get(proof.intentHash);
        if (existing) {
          assert.deepEqual(existing.ack, proof);
          return existing;
        }
        event = { kind: "ack", proof };
      } else if (method === "ledgera_rejectIntent")
        event = { kind: "rejected", proof: rejection.parse(input) };
      else if (method === "ledgera_expireIntent") {
        const anchor = await op.block(settlement.blockTag);
        event = {
          kind: "expired",
          proof: {
            intentHash: (input as { intentHash: Hex }).intentHash,
            height: Number(anchor.number),
            blockHash: anchor.hash,
          },
        };
      } else {
        const { rawTx, ...fields } = submission.parse(input);
        raw = rawTx;
        const proof = { ...fields, txHash: keccak256(raw) };
        await verify(
          n.relay.gateway,
          digest(n, "GatewaySubmission", proof),
          proof.signature,
        );
        event = { kind: "accepted", proof, seq: entries.length + 1 };
      }
      const previous = book.states.get(event.proof.intentHash);
      if (previous?.result) {
        if (
          event.kind === "accepted" &&
          (previous.result.kind !== "accepted" ||
            previous.result.proof.txHash !== event.proof.txHash)
        )
          throw new InvalidRequest("ALREADY_RESOLVED");
        return previous;
      }
      if (event.kind !== "accepted") {
        if (event.kind === "rejected" || event.kind === "expired") {
          const height = await evidence(event);
          assert(
            height !== undefined &&
              height <= Number((await op.block(settlement.blockTag)).number),
          );
        }
        await book.check(event);
      }
    } catch {
      throw new InvalidRequest("INVALID_INTENT");
    }
    const state = book.states.get(event.proof.intentHash);
    if (event.kind === "accepted" && raw) {
      if (!state) throw new InvalidRequest("UNKNOWN_INTENT");
      const { intent } = state.ack;
      const proof = event.proof;
      async function deny(errorCode: string) {
        await appendEvent({
          kind: "denied",
          proof,
          errorCode,
        });
        throw new InvalidRequest(errorCode);
      }
      if (pending()) throw new InvalidRequest("OP_INCLUSION_PENDING");
      if (intent.deadline < Number((await op.block("latest")).timestamp))
        return deny("EXPIRED");
      const policy = await book.check(event, raw).catch(() => undefined);
      if (!policy) return deny("PAYLOAD_MISMATCH");
      async function membership(address: Address) {
        const fn = {
          abi: kycRegistryAbi,
          functionName: "getMembership",
        } as const;
        const data = await op.call(
          n.relay.registry,
          encodeFunctionData({ ...fn, args: [address] }),
          "latest",
        );
        return decodeFunctionResult({ ...fn, data });
      }
      const chainHashFn = {
        abi: ledgerForwarderAbi,
        functionName: "chainHashes",
      } as const;
      async function validHead(address: Address, expected: Hex) {
        const data = await op.call(
          n.relay.forwarder,
          encodeFunctionData({ ...chainHashFn, args: [address] }),
          "latest",
        );
        return decodeFunctionResult({ ...chainHashFn, data }) === expected;
      }
      if (!(await validHead(intent.sender, policy.prevChainHash)))
        return deny("INVALID_CHAIN_HASH");
      const [owner, active] = await membership(intent.sender);
      if (
        owner.vaspId !== intent.vaspId ||
        (policy.role === "cancel" ? owner.status === 0 : !active)
      )
        return deny("SENDER_NOT_ALLOWED");
      if (owner.kind === 2 && policy.role === "transfer") {
        const [recipient, eligible] = await membership(policy.recipient);
        if (
          recipient.kind !== 1 ||
          !eligible ||
          recipient.vaspId !== intent.vaspId
        )
          return deny("SENDER_NOT_ALLOWED");
      } else if (
        policy.role !== "cancel" &&
        owner.kind !==
          (policy.role === "admin" ? 4 : policy.role === "inventory" ? 2 : 1)
      )
        return deny("SENDER_NOT_ALLOWED");
      const [result] = await admit(
        [{ raw, receivedAtMs: Date.now() }],
        undefined,
        await signedRecord(event),
      );
      if ("error" in result) return deny(result.error);
    } else await appendEvent(event);
    return book.states.get(event.proof.intentHash);
  }
  async function replay() {
    for await (const record of journal.replay()) {
      if (record.audit) {
        const event = record.audit.event;
        assert.equal(
          record.admissions.length,
          event.kind === "accepted" ? 1 : 0,
        );
        if (event.kind === "accepted")
          assert.equal(event.seq, entries.length + 1);
        await book.replay(
          record.audit,
          domain.verifyingContract,
          record.admissions[0]?.raw,
        );
        if (event.kind === "rejected" || event.kind === "expired")
          pendingAnchors.add(event);
      }
      await admit(record.admissions, record.admissions, record.audit);
    }
  }
  try {
    await journal.bind(
      JSON.stringify([
        "op-v1",
        chainId,
        options.op.genesis,
        genesisHash,
        options.relay,
        options.op.receiptLog,
      ]),
    );
    await replay();
    await op.verifyHistory(entries);
  } catch (error) {
    await journal.close();
    throw error;
  }

  // After an uncertain commit only replay can distinguish a lost reply from a lost write.
  let tail = Promise.resolve();
  function ordered<T>(operation: () => Promise<T>) {
    const result = tail.then(async () => {
      assert(!stopped, "Sequencer stopped");
      return operation();
    });
    tail = result.then(
      () => {},
      (error) => {
        if (
          !stopped &&
          !(error instanceof InvalidRequest) &&
          !(error instanceof OpUnavailable) &&
          !(error instanceof RpcError)
        ) {
          console.error("Execution halted:", error);
          stopped = true;
        }
      },
    );
    return result;
  }
  function write<T>(operation: () => Promise<T>) {
    return ordered(async () => {
      await reconcileEvidence();
      if (conflict) throw new InvalidRequest("INTENT_EVIDENCE_CONFLICT");
      return operation();
    });
  }
  return {
    op,
    evidenceConflict: () => conflict,
    pump: () =>
      ordered(async () => {
        through = await op.pump(entries, positions);
        reserved.clear();
        await reconcileEvidence();
      }),
    opCheckpoint: () =>
      ordered(async () => {
        const point = {
          ...book.head(),
          blockHash: (await op.block("finalized")).hash,
        };
        const signature = await sign(
          signer,
          digest(book.network, "OpIntentCheckpoint", {
            ...point,
            admitted: entries.length,
          }),
        );
        return {
          checkpoint: { ...point, signature },
          admitted: entries.length,
        };
      }),
    entries,
    lookup,
    positions,
    head,
    pending,
    async close() {
      stopped = true;
      await tail;
      await journal.close();
    },
    book,
    changeIntent: (method: string, input: unknown) =>
      write(() => changeIntent(method, input)),
    stopped: () => stopped,
    batch: (inputs: Submission[]) => write(() => admit(inputs)),
  };
}
export type Sequencer = Awaited<ReturnType<typeof openSequencer>>;
