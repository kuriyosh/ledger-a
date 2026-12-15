import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  type Address,
  type Hex,
  keccak256,
  type LocalAccount,
  parseTransaction,
  recoverAddress,
  recoverTransactionAddress,
} from "viem";
import {
  hashReceiptDigest,
  hashReceiptEntry,
  receiptGenesisHash,
  signReceipt,
} from "../../packages/shared/src/receipt.ts";
import { Journal } from "./raft.ts";

export type Submission = { raw: Hex; receivedAtMs: number };
type Admission = Submission & {
  seq: number;
  txHash: Hex;
  sender: Address;
  prevHash: Hex;
  entryHash: Hex;
  signature: Hex;
};
type Block = {
  hash: Hex;
  header: {
    parentHash: Hex;
    extraData: Hex;
    number: Hex;
    timestamp: Hex;
    gasUsed: Hex;
  };
  transactions: Hex[];
  success: boolean[];
};
type Record = { admissions: Admission[] } | { block: Block };

async function execution(relayers: Address[]) {
  const binary = fileURLToPath(
    new URL("./target/debug/ledgera-execution", import.meta.url),
  );
  const child = spawn(binary, relayers, {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  return {
    async request<T>(message: object): Promise<T> {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      const reply = await lines.next();
      if (reply.done) throw new Error("Reth execution process exited");
      return JSON.parse(reply.value);
    },
    close: () => child.kill(),
  };
}

export async function openSequencer(
  endpoint: string,
  relayers: Address[],
  signer: LocalAccount,
) {
  const journal = new Journal<Record>(endpoint);
  const engine = await execution(relayers);
  let nonces = new Map(relayers.map((address) => [address, 0]));
  const domain = { chainId: 31337, verifyingContract: signer.address };
  let head = receiptGenesisHash(domain);
  let seq = 0;
  let receivedAtMs = 0;
  let finalized: Block | undefined;
  const pending: Admission[] = [];

  async function admit(inputs: Submission[], replay?: Admission[]) {
    assert(inputs.length > 0);
    const admissions: Admission[] = [];
    const next = new Map(nonces);
    let prevHash = head;
    let time = receivedAtMs;
    for (const [index, input] of inputs.entries()) {
      const raw = input.raw;
      const tx = parseTransaction(raw);
      assert(tx.type === "eip1559" && tx.chainId === domain.chainId);
      const sender = await recoverTransactionAddress({
        serializedTransaction: raw as `0x02${string}`,
      });
      const nonce = next.get(sender);
      assert(nonce !== undefined, "Unregistered relayer");
      assert.equal(tx.nonce, nonce, "Unexpected relayer nonce");
      next.set(sender, nonce + 1);
      time = Math.max(time, input.receivedAtMs);
      const receipt = {
        seq: BigInt(seq + index + 1),
        txHash: keccak256(raw),
        sender,
        receivedAtMs: BigInt(time),
        prevHash,
      };
      const signature = replay
        ? replay[index].signature
        : await signReceipt(signer, domain, receipt);
      if (replay) {
        const address = await recoverAddress({
          hash: hashReceiptDigest(domain, receipt),
          signature,
        });
        assert.equal(address, signer.address, "Invalid receipt signature");
      }
      const entryHash = hashReceiptEntry(receipt);
      admissions.push({
        ...receipt,
        raw,
        seq: Number(receipt.seq),
        receivedAtMs: time,
        entryHash,
        signature,
      });
      prevHash = entryHash;
    }
    if (replay) assert.deepEqual(admissions, replay);
    else await journal.append({ admissions });
    nonces = next;
    pending.push(...admissions);
    seq += admissions.length;
    head = prevHash;
    receivedAtMs = time;
    return admissions;
  }

  async function seal(timestamp: number, replay?: Block) {
    assert(pending.length > 0);
    const block = await engine.request<Block>({
      method: "propose",
      timestamp,
      head,
      transactions: pending.map(({ raw }) => raw),
    });
    assert.equal(block.header.extraData, head);
    assert.deepEqual(
      block.transactions,
      pending.map(({ txHash }) => txHash),
    );
    assert.equal(block.success.length, pending.length);
    if (finalized) assert.equal(block.header.parentHash, finalized.hash);
    if (replay) assert.deepEqual(block, replay, "Reth replay mismatch");
    else await journal.append({ block });
    assert.equal(
      await engine.request({ method: "commit", hash: block.hash }),
      block.hash,
    );
    finalized = block;
    pending.length = 0;
    return block;
  }

  try {
    for await (const record of journal.replay()) {
      if ("admissions" in record)
        await admit(record.admissions, record.admissions);
      else await seal(Number(record.block.header.timestamp), record.block);
    }
  } catch (error) {
    engine.close();
    throw error;
  }

  // A failed write may have reached the quorum. Do not reuse its slot or speculative state.
  let tail = Promise.resolve();
  function ordered<T>(operation: () => Promise<T>) {
    const result = tail.then(operation);
    tail = result.then(() => {});
    tail.catch(() => engine.close());
    return result;
  }
  return {
    admit: (batch: Submission[]) => ordered(() => admit(batch)),
    seal: (timestamp: number) => ordered(() => seal(timestamp)),
    call: (to: Address, data: Hex) =>
      ordered(() => engine.request<Hex>({ method: "call", to, data })),
    finalized: () => finalized,
    close: engine.close,
  };
}
