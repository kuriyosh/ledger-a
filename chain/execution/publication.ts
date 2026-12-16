import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  getAddress,
  type Hex,
  http,
  keccak256,
  toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  openSequencer,
  type RecordEntry,
  type Sequencer,
} from "./sequencer.ts";

export type Batch = NonNullable<ReturnType<Sequencer["publication"]>>;
type Genesis = {
  chainId: number;
  gasLimit: number;
  relayers: Address[];
  receiptSigner: Address;
  registry: Address;
  relay?: import("../../packages/shared/src/intent.ts").RelayConfig;
};
const magic = Buffer.from("LGA1");
const chunk = 96000;
export function encodeBatch(batch: Batch) {
  const body = deflateRawSync(Buffer.from(JSON.stringify(batch)));
  const count = Math.ceil(body.length / chunk);
  const digest = Buffer.from(keccak256(body).slice(2), "hex");
  return Array.from({ length: count }, (_, i) => {
    const prefix = Buffer.alloc(16);
    magic.copy(prefix);
    prefix.writeBigUInt64BE(BigInt(batch.header.number), 4);
    prefix.writeUInt16BE(i, 12);
    prefix.writeUInt16BE(count, 14);
    return toHex(
      Buffer.concat([
        prefix,
        digest,
        body.subarray(i * chunk, (i + 1) * chunk),
      ]),
    );
  });
}
export function decodeBatches(inputs: Hex[]) {
  const batches: Batch[] = [];
  const seen = new Map<string, Hex>();
  let parts: Buffer[] = [];
  for (const input of inputs) {
    const frame = Buffer.from(input.slice(2), "hex");
    if (!frame.subarray(0, 4).equals(magic)) continue;
    assert(frame.length > 48 && frame.length <= chunk + 48, "Bad frame size");
    const height = Number(frame.readBigUInt64BE(4));
    const index = frame.readUInt16BE(12),
      count = frame.readUInt16BE(14);
    const key = `${height}/${index}`;
    if (seen.has(key)) {
      assert.equal(seen.get(key), input, "Conflicting L1 data");
      continue;
    }
    assert(
      height === batches.length + 1 &&
        index === parts.length &&
        index < count &&
        count <= 512,
      "L1 publication gap",
    );
    seen.set(key, input);
    parts.push(frame.subarray(48));
    if (parts.length === count) {
      const body = Buffer.concat(parts);
      assert.equal(
        keccak256(body),
        toHex(frame.subarray(16, 48)),
        "Damaged L1 batch",
      );
      const batch: Batch = JSON.parse(
        inflateRawSync(body, { maxOutputLength: 64000000 }).toString(),
      );
      assert.equal(Number(batch.header.number), height);
      batches.push(batch);
      parts = [];
    }
  }
  return { batches, partial: parts.length };
}
export async function reconstruct(genesis: Genesis, batches: Batch[]) {
  async function* records(): AsyncGenerator<RecordEntry> {
    for (const { admissions, decision, audit } of batches) {
      let index = 0;
      for (const entry of audit ?? []) {
        const event = entry.event;
        if (event.kind === "accepted") {
          while (admissions[index]?.seq < event.seq)
            yield { admissions: [admissions[index++]] };
          assert.equal(admissions[index]?.seq, event.seq);
          yield { admissions: [admissions[index++]], audit: entry };
        } else yield { admissions: [], audit: entry };
      }
      if (admissions.length > index)
        yield { admissions: admissions.slice(index) };
      yield decision;
    }
  }
  const node = await openSequencer(
    records(),
    genesis.relayers,
    genesis.receiptSigner,
    {
      chainId: genesis.chainId,
      gasLimit: genesis.gasLimit,
      registry: genesis.registry,
      relay: genesis.relay,
    },
  );
  try {
    for (const [i, batch] of batches.entries())
      assert.deepEqual(
        node.blocks[i + 1].header,
        batch.header,
        "Reconstructed header mismatch",
      );
    return node.finalized();
  } finally {
    node.close();
  }
}
export function dataCost(inputs: Hex[]) {
  let bytes = 0,
    tokens = 0;
  for (const input of inputs) {
    for (const b of Buffer.from(input.slice(2), "hex")) {
      bytes++;
      tokens += b === 0 ? 1 : 4;
    }
  }
  return { bytes, calldataFloorGas: 21000 * inputs.length + 10 * tokens };
}
export async function scanL1(url: string, publisher: Address, start: bigint) {
  const client = createPublicClient({ transport: http(url), cacheTime: 0 });
  const tip = await client.getBlockNumber();
  const inputs: Hex[] = [];
  let previous: Hex | undefined;
  for (let n = start; n <= tip; n++) {
    const block = await client.getBlock({
      blockNumber: n,
      includeTransactions: true,
    });
    if (previous)
      assert.equal(block.parentHash, previous, "L1 reorganized during scan");
    previous = block.hash;
    for (const tx of block.transactions) {
      if (
        getAddress(tx.from) !== publisher ||
        !tx.to ||
        getAddress(tx.to) !== publisher ||
        !tx.input.startsWith("0x4c474131")
      )
        continue;
      const receipt = await client.getTransactionReceipt({ hash: tx.hash });
      assert.equal(receipt.blockHash, block.hash);
      if (receipt.status === "success") inputs.push(tx.input);
    }
  }
  if (previous)
    assert.equal(
      (await client.getBlock({ blockNumber: tip })).hash,
      previous,
      "L1 reorganized during scan",
    );
  return { inputs, ...decodeBatches(inputs) };
}

export async function publishOnce(
  l1: string,
  l2: string,
  key: Hex,
  start: bigint,
  l1ChainId: number,
  maxFrames: number,
) {
  const account = privateKeyToAccount(key);
  const client = createPublicClient({ transport: http(l1), cacheTime: 0 });
  const wallet = createWalletClient({ account, transport: http(l1) });
  assert.equal(await client.getChainId(), l1ChainId, "Wrong L1 chain");
  assert(start >= 0n && start <= (await client.getBlockNumber()));
  assert(
    !(await client.getCode({ address: account.address })),
    "Publisher must be an EOA",
  );
  const { batches, inputs, partial } = await scanL1(l1, account.address, start);
  async function getBatch(height: number): Promise<Batch | null> {
    const response = await fetch(l2, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "ledgera_getBatch",
        params: [toHex(height)],
      }),
      signal: AbortSignal.timeout(10000),
    });
    const body = await response.json();
    assert(response.ok && "result" in body);
    return body.result;
  }
  if (batches.length)
    assert.equal(
      (await getBatch(batches.length))?.decision.hash,
      batches.at(-1)?.decision.hash,
      "L1 and L2 disagree",
    );
  const sent: Hex[] = [];
  let height = batches.length + 1;
  while (sent.length < maxFrames) {
    const batch = await getBatch(height++);
    if (!batch) break;
    const frames = encodeBatch(batch);
    let offset = 0;
    if (!sent.length && partial) {
      assert.deepEqual(frames.slice(0, partial), inputs.slice(-partial));
      offset = partial;
    }
    for (const data of frames.slice(offset)) {
      if (sent.length >= maxFrames) break;
      const hash = await wallet.sendTransaction({
        chain: null,
        to: account.address,
        data,
      });
      assert.equal(
        (await client.waitForTransactionReceipt({ hash, timeout: 120000 }))
          .status,
        "success",
      );
      sent.push(data);
    }
  }
  return { frames: sent.length, ...dataCost(sent) };
}

if (import.meta.main) {
  const env = process.env;
  assert(
    env.L1_URL &&
      env.L1_START_BLOCK &&
      env.PUBLISHER_ADDRESS &&
      env.GENESIS_FILE,
  );
  const publisher = getAddress(env.PUBLISHER_ADDRESS);
  const start = BigInt(env.L1_START_BLOCK);
  const genesis: Genesis = JSON.parse(await readFile(env.GENESIS_FILE, "utf8"));
  if (process.argv[2] === "publish") {
    assert(
      env.PUBLISHER_KEY_FILE &&
        env.SEQUENCER_URL &&
        env.L1_CHAIN_ID &&
        env.ALLOW_PUBLIC_CALLDATA === "yes",
    );
    const key = (await readFile(env.PUBLISHER_KEY_FILE, "utf8")).trim() as Hex;
    assert.equal(privateKeyToAccount(key).address, publisher);
    const client = createPublicClient({ transport: http(env.SEQUENCER_URL) });
    assert.equal(await client.getChainId(), genesis.chainId);
    console.log(
      await publishOnce(
        env.L1_URL,
        env.SEQUENCER_URL,
        key,
        start,
        Number(env.L1_CHAIN_ID),
        Number(env.MAX_FRAMES ?? 1),
      ),
    );
  } else {
    assert.equal(process.argv[2], "verify");
    const { batches, partial } = await scanL1(env.L1_URL, publisher, start);
    assert(batches.length && !partial, "No complete publication");
    const tip = await reconstruct(genesis, batches);
    console.log({
      hash: tip?.hash,
      height: tip?.header.number,
      stateRoot: tip?.header.stateRoot,
    });
  }
}
