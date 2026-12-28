import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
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
  type Checkpoint,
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
import { type OpConfig, openOp } from "./op.ts";
import { Journal } from "./raft.ts";

export type Submission = { raw: Hex; receivedAtMs: number };
export type Admission = Submission & {
  seq: number;
  txHash: Hex;
  sender: Address;
  prevHash: Hex;
  entryHash: Hex;
  signature: Hex;
};
export type Result = {
  gasUsed: number;
  cumulativeGasUsed: number;
  contractAddress: Address | null;
  logsBloom: Hex;
  logs: { address: Address; topics: Hex[]; data: Hex }[];
};
export type Block = {
  hash: Hex;
  header: {
    parentHash: Hex;
    extraData: Hex;
    number: Hex;
    timestamp: Hex;
    gasUsed: Hex;
    stateRoot: Hex;
  };
  transactions: Hex[];
  success: boolean[];
  results: Result[];
  excluded: { hash: Hex; reason: string }[];
};
export type Decision = {
  hash: Hex;
  digest: string;
  timestamp: number;
  through: number;
  admitted: number;
  checkpoint?: Checkpoint;
};
export type RecordEntry =
  | { admissions: Admission[]; audit?: AuditEntry }
  | Decision;
export type Options = {
  op?: OpConfig;
  chainId?: number;
  gasLimit?: number;
  dataDir?: string;
  writer?: string;
  registry?: Address;
  relay?: RelayConfig;
};
export type Account = {
  nonce: number;
  balance: Hex;
  code: Hex;
  eligible: boolean;
};
export type Simulation = { success: boolean; data: Hex; gas: number };
export type Outcome = Admission | { error: string };

async function execution(relayers: Address[], options: Options) {
  const binary =
    process.env.LEDGERA_EXECUTION_BIN ??
    fileURLToPath(new URL("./target/debug/ledgera-execution", import.meta.url));
  const child = spawn(binary, relayers, {
    stdio: ["pipe", "pipe", "inherit"],
    env: {
      EXEC_CHAIN_ID: options.chainId?.toString(),
      EXEC_GAS_LIMIT: options.gasLimit?.toString(),
      EXEC_DATA_DIR: options.dataDir,
    },
  });
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  await once(child, "spawn");
  child.stdin.on("error", () => child.kill());
  return {
    async request<T>(message: object): Promise<T> {
      if (!child.stdin.writable || child.killed)
        throw new Error("Execution stopped");
      child.stdin.write(`${JSON.stringify(message)}\n`);
      const reply = await lines.next();
      if (reply.done) throw new Error("Reth execution process exited");
      return JSON.parse(reply.value);
    },
    close: () => child.kill(),
  };
}

export class InvalidRequest extends Error {}

export async function openSequencer(
  endpoint: string | AsyncIterable<RecordEntry>,
  relayers: Address[],
  signer: LocalAccount | Address,
  options: Options = {},
) {
  const journal =
    typeof endpoint === "string"
      ? new Journal<RecordEntry>(endpoint, options.writer)
      : undefined;
  function writer() {
    assert(journal, "Read-only reconstruction");
    return journal;
  }
  async function connectOp(config: OpConfig) {
    assert(options.chainId && options.registry && typeof signer !== "string");
    return openOp(config, options.chainId, options.registry, signer);
  }
  const op = options.op ? await connectOp(options.op) : undefined;
  const engine = op ? undefined : await execution(relayers, options);
  const chainId = options.chainId ?? 31337;
  const gasLimit = options.gasLimit ?? 60_000_000;
  const domain = {
    chainId,
    verifyingContract: typeof signer === "string" ? signer : signer.address,
  };
  const book = options.relay
    ? new IntentBook({ chainId, relay: options.relay })
    : undefined;
  const decisions: Decision[] = [];
  const genesisHash = receiptGenesisHash(domain);
  const entries: Admission[] = [];
  const lookup = new Map<Hex, Admission>();
  const blocks: Block[] = [];
  const byHash = new Map<Hex, Block>();
  const positions = new Map<Hex, { height: number; index: number }>();
  const exclusions = new Map<Hex, string>();
  const ranges = new Map<number, { from: number; to: number }>();
  const nonces = new Map<Address, number>();
  const reserved = new Map<Address, bigint>();
  const confirmed = new Map<Address, number>();
  const lastAdmission = new Map<Address, number>();
  let through = 0;
  let restored = 0;
  let checkpoint: Hex;
  const head = () => entries.at(-1)?.entryHash ?? genesisHash;
  const finalized = () => blocks.at(-1);
  const pending = () => entries.length - through;
  const read = async <T>(query: object): Promise<T> => {
    assert(engine);
    const result = await engine.request<T & { error?: string }>({
      method: "read",
      ...query,
    });
    if (result.error) throw new InvalidRequest(result.error);
    return result;
  };
  const account = (address: Address, number?: number, raw?: Hex) =>
    op
      ? op.account(address)
      : read<Account>({
          kind: "account",
          raw,
          address,
          number,
          registry: options.registry,
        });

  function batchAt(start: number) {
    const batch: Admission[] = [];
    let gas = 0;
    for (let i = start; i < entries.length && batch.length < 200; i++) {
      const entry = entries[i];
      const next = gas + Number(parseTransaction(entry.raw).gas);
      if (next > gasLimit) break;
      batch.push(entry);
      gas = next;
    }
    return batch;
  }

  function plan(batch: Admission[], timestamp: number) {
    return {
      timestamp,
      head: batch.at(-1)?.entryHash ?? head(),
      registry: options.registry,
      transactions: batch.map(({ raw }) => raw),
    };
  }

  function pendingRead<T>(query: object) {
    if (op) {
      const { kind, to, data } = query as {
        kind: string;
        to: Address;
        data: Hex;
      };
      assert.equal(kind, "call");
      return op
        .call(to, data, "latest")
        .then((data) => ({ success: true, data }) as T);
    }
    let timestamp = Math.max(
      Number(blocks[blocks.length - 1].header.timestamp) + 1,
      Math.floor(Date.now() / 1000),
    );
    const plans = [];
    let start = through;
    do {
      const batch = batchAt(start);
      plans.push(plan(batch, timestamp++));
      start += batch.length;
    } while (start < entries.length);
    return read<T>({ ...query, method: "pending", plans });
  }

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
    if (journal && tx.nonce !== nonce)
      throw new InvalidRequest(
        tx.nonce < nonce ? "NONCE_TOO_LOW" : "NONCE_GAP",
      );
    if (
      options.relay &&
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
      const state = await account(sender, undefined, raw).catch((error) => {
        if (error instanceof InvalidRequest)
          throw new InvalidRequest("INVALID_TX");
        throw error;
      });
      if (!state.eligible) throw new InvalidRequest("SENDER_NOT_ALLOWED");
      if (op) {
        if (state.nonce !== tx.nonce)
          throw new InvalidRequest("OP_NONCE_CONFLICT");
        const head = await op.block("latest");
        if (tx.gas > BigInt(head.gasLimit))
          throw new InvalidRequest("GAS_LIMIT_TOO_HIGH");
        if ((tx.maxFeePerGas ?? 0n) < BigInt(head.baseFeePerGas))
          throw new InvalidRequest("MAX_FEE_TOO_LOW");
      }
      if (BigInt(state.balance) < total)
        throw new InvalidRequest("INSUFFICIENT_FUNDS");
    }
    funds.set(sender, total);
    expected.set(sender, nonce + 1);
    return { sender, txHash };
  }

  function cost(entry: Admission) {
    const tx = parseTransaction(entry.raw);
    return (tx.gas ?? 0n) * (tx.maxFeePerGas ?? 0n) + (tx.value ?? 0n);
  }
  async function admit(
    inputs: Submission[],
    replay?: Admission[],
    audit?: AuditEntry,
  ) {
    if (op && !replay && pending())
      throw new InvalidRequest("OP_INCLUSION_PENDING");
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
        : typeof signer !== "string"
          ? await signReceipt(signer, domain, receipt)
          : undefined;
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
      await writer().append({ admissions, audit });
      if (audit) book?.apply(audit);
    }
    for (const entry of admissions) {
      entries.push(entry);
      lookup.set(entry.txHash, entry);
      lastAdmission.set(entry.sender, entry.seq);
      nonces.set(entry.sender, next.get(entry.sender) as number);
      reserved.set(entry.sender, funds.get(entry.sender) ?? 0n);
    }
    return outcomes;
  }

  async function signedRecord(event: Event): Promise<AuditEntry> {
    assert(book && typeof signer !== "string");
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
    assert(book);
    const audit = await signedRecord(event);
    await writer().append({ admissions: [], audit });
    book.apply(audit);
  }
  async function evidence(event: Event) {
    if (op) {
      if (event.kind !== "rejected" && event.kind !== "expired") return;
      const anchor = await op.request<{ number: Hex; timestamp: Hex }>(
        "eth_getBlockByHash",
        event.proof.blockHash,
        false,
      );
      assert(
        anchor &&
          (await op.block(anchor.number)).hash === event.proof.blockHash,
      );
      assert(
        Number(anchor.number) <= Number((await op.block("finalized")).number),
      );
      if (event.kind === "expired") {
        const state = book?.states.get(event.proof.intentHash);
        assert(
          state &&
            event.proof.height === Number(anchor.number) &&
            Number(anchor.timestamp) > state.ack.intent.deadline,
        );
      }
      return;
    }
    if (event.kind === "rejected") assert(byHash.has(event.proof.blockHash));
    if (event.kind === "expired") {
      const block = blocks[event.proof.height];
      const state = book?.states.get(event.proof.intentHash);
      assert(
        state &&
          block.hash === event.proof.blockHash &&
          Number(block.header.timestamp) > state.ack.intent.deadline,
      );
    }
  }
  async function changeIntent(method: string, input: unknown) {
    if (!book) throw new InvalidRequest("INTENTS_DISABLED");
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
        const anchor = op ? await op.block("finalized") : null;
        event = {
          kind: "expired",
          proof: {
            intentHash: (input as { intentHash: Hex }).intentHash,
            height: anchor ? Number(anchor.number) : blocks.length - 1,
            blockHash: anchor?.hash ?? blocks[blocks.length - 1].hash,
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
        await evidence(event);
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
      if (op && pending()) throw new InvalidRequest("OP_INCLUSION_PENDING");
      if (
        intent.deadline <
        Number(
          op
            ? (await op.block("latest")).timestamp
            : finalized()?.header.timestamp,
        )
      )
        return deny("EXPIRED");
      const policy = await book.check(event, raw).catch(() => undefined);
      if (!policy) return deny("PAYLOAD_MISMATCH");
      async function membership(address: Address) {
        const fn = { abi: kycRegistryAbi, functionName: "getAccount" } as const;
        const call = await pendingRead<Simulation>({
          kind: "call",
          to: n.relay.registry,
          data: encodeFunctionData({ ...fn, args: [address] }),
        });
        return decodeFunctionResult({ ...fn, data: call.data });
      }
      const chainHashFn = {
        abi: ledgerForwarderAbi,
        functionName: "chainHashes",
      } as const;
      async function validHead(address: Address, expected: Hex) {
        const response = await pendingRead<Simulation>({
          kind: "call",
          to: n.relay.forwarder,
          data: encodeFunctionData({ ...chainHashFn, args: [address] }),
        });
        return (
          response.success &&
          decodeFunctionResult({ ...chainHashFn, data: response.data }) ===
            expected
        );
      }
      if (!(await validHead(intent.sender, policy.prevChainHash)))
        return deny("INVALID_CHAIN_HASH");
      const owner = await membership(intent.sender);
      if (
        owner.vaspId !== intent.vaspId ||
        (policy.role === "cancel" ? owner.status === 0 : owner.status !== 1)
      )
        return deny("SENDER_NOT_ALLOWED");
      if (owner.kind === 2 && policy.role === "transfer") {
        const recipient = await membership(policy.recipient);
        if (
          recipient.kind !== 1 ||
          recipient.status !== 1 ||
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
  async function seal(timestamp: number, replay?: Decision) {
    assert(engine, "OP blocks are produced by op-node");
    const batch = batchAt(through);
    const end = through + batch.length;
    const candidate = plan(batch, timestamp);
    const fromArchive = blocks.length <= restored;
    const block =
      fromArchive && replay
        ? await engine.request<Block>({
            method: "block",
            number: blocks.length,
          })
        : await engine.request<Block>({
            method: "propose",
            ...candidate,
          });
    assert.equal(block.header.extraData, candidate.head);
    assert.equal(Number(block.header.number), blocks.length);
    assert.equal(block.header.parentHash, finalized()?.hash);
    const skipped = new Set(block.excluded.map(({ hash }) => hash));
    assert.deepEqual(
      block.transactions,
      batch.map((e) => e.txHash).filter((hash) => !skipped.has(hash)),
    );
    assert.equal(block.transactions.length + skipped.size, batch.length);
    assert.equal(block.success.length, block.transactions.length);
    assert.equal(block.results.length, block.transactions.length);
    const decision: Decision = {
      hash: block.hash,
      digest: createHash("sha256").update(JSON.stringify(block)).digest("hex"),
      timestamp,
      through: end,
      // A checkpoint covers accepted intents even when their transactions spill into later blocks.
      admitted: entries.length,
    };
    if (book) {
      const point = { ...book.head(), blockHash: block.hash };
      const hash = digest(book.network, "IntentCheckpoint", point);
      if (replay) {
        assert(replay.checkpoint);
        await verify(
          domain.verifyingContract,
          hash,
          replay.checkpoint.signature,
        );
        decision.checkpoint = {
          ...point,
          signature: replay.checkpoint.signature,
        };
      } else {
        assert(typeof signer !== "string");
        decision.checkpoint = { ...point, signature: await sign(signer, hash) };
      }
    }
    if (replay) assert.deepEqual(decision, replay, "Reth replay mismatch");
    else await writer().append(decision);
    if (!fromArchive)
      assert.equal(
        await engine.request({ method: "commit", hash: block.hash }),
        block.hash,
      );
    if (blocks.length === restored)
      assert.equal(block.hash, checkpoint, "MDBX checkpoint mismatch");
    if (batch.length) ranges.set(blocks.length, { from: through + 1, to: end });
    for (const entry of batch)
      reserved.set(
        entry.sender,
        (reserved.get(entry.sender) ?? 0n) - cost(entry),
      );
    for (const [index, hash] of block.transactions.entries()) {
      positions.set(hash, { height: blocks.length, index });
      const entry = lookup.get(hash);
      assert(entry);
      confirmed.set(
        entry.sender,
        Number(parseTransaction(entry.raw).nonce) + 1,
      );
    }
    for (const { hash, reason } of block.excluded) {
      const entry = lookup.get(hash);
      assert(entry);
      exclusions.set(hash, reason);
    }
    for (const entry of batch) {
      if (lastAdmission.get(entry.sender) === entry.seq)
        nonces.set(entry.sender, confirmed.get(entry.sender) ?? 0);
    }
    decisions.push(decision);
    through = end;
    blocks.push(block);
    byHash.set(block.hash, block);
    return block;
  }

  async function sync(local = false) {
    for await (const record of typeof endpoint === "string"
      ? writer().replay(local)
      : endpoint) {
      if ("admissions" in record) {
        if (record.audit) {
          assert(book);
          const event = record.audit.event;
          await evidence(event);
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
        }
        await admit(record.admissions, record.admissions, record.audit);
      } else await seal(record.timestamp, record);
    }
    if (op) return;
    assert(blocks.length > restored, "Raft log behind local checkpoint");
  }
  if (op && options.op) {
    await writer().bind(
      JSON.stringify([
        "op-v1",
        chainId,
        options.op.genesis,
        genesisHash,
        options.relay,
        options.op.receiptLog,
      ]),
    );
    await sync();
  } else {
    assert(engine);
    try {
      const info = await engine.request<{
        genesis: Block;
        height: number;
        hash: Hex;
      }>({ method: "info" });
      restored = info.height;
      checkpoint = info.hash;
      const genesis = {
        ...info.genesis,
        transactions: [],
        success: [],
        excluded: [],
        results: [],
      };
      blocks.push(genesis);
      byHash.set(genesis.hash, genesis);
      await journal?.bind(
        JSON.stringify([
          genesis.hash,
          genesisHash,
          options.registry ?? null,
          options.relay ?? null,
          "v3",
        ]),
      );
      await sync();
    } catch (error) {
      engine.close();
      throw error;
    }
  }

  // After an uncertain commit only replay can distinguish a lost reply from a lost write.
  let tail = Promise.resolve();
  let stopped = false;
  const close = () => {
    stopped = true;
    engine?.close();
  };
  function ordered<T>(operation: () => Promise<T>) {
    const result = tail.then(async () => {
      assert(!stopped, "Sequencer stopped");
      return operation();
    });
    tail = result.then(
      () => {},
      (error) => {
        if (!stopped && !(error instanceof InvalidRequest)) {
          console.error("Execution halted:", error);
          close();
        }
      },
    );
    return result;
  }
  return {
    op,
    pump: () =>
      ordered(async () => {
        assert(op);
        through = await op.pump(entries, positions);
        reserved.clear();
      }),
    opCheckpoint: () =>
      ordered(async () => {
        assert(op && book && typeof signer !== "string");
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
    chainId,
    gasLimit,
    entries,
    lookup,
    blocks,
    byHash,
    positions,
    exclusions,
    ranges,
    nonces,
    head,
    pending,
    finalized,
    close,
    book,
    changeIntent: (method: string, input: unknown) =>
      ordered(() => changeIntent(method, input)),
    checkpoint: () => decisions.at(-1)?.checkpoint,
    publication(height: number) {
      const decision = decisions[height - 1];
      if (!decision) return null;
      return {
        decision,
        audit: book?.records.slice(
          decisions[height - 2]?.checkpoint?.position ?? 0,
          decision.checkpoint?.position,
        ),
        header: blocks[height].header,
        admissions: entries.slice(
          decisions[height - 2]?.admitted ?? 0,
          decision.admitted,
        ),
      };
    },
    stopped: () => stopped,
    elect: () => writer().elect(),
    sync: (local = false) => ordered(() => sync(local)),
    batch: (inputs: Submission[]) => ordered(() => admit(inputs)),
    admit: async (inputs: Submission[]) =>
      (await ordered(() => admit(inputs))).map((item) => {
        if ("error" in item) throw new InvalidRequest(item.error);
        return item;
      }),
    seal: (timestamp: number) => ordered(() => seal(timestamp)),
    account: (address: Address, number?: number) =>
      ordered(() => account(address, number)),
    read: <T>(query: object) => ordered(() => read<T>(query)),
    pendingRead: <T>(query: object) => ordered(() => pendingRead<T>(query)),
    call: async (to: Address, data: Hex) =>
      (await ordered(() => read<Simulation>({ kind: "call", to, data }))).data,
  };
}
export type Sequencer = Awaited<ReturnType<typeof openSequencer>>;
