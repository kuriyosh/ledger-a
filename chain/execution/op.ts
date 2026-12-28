import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type Address,
  decodeEventLog,
  decodeFunctionResult,
  encodeFunctionData,
  type Hex,
  keccak256,
  type LocalAccount,
  parseAbi,
  toHex,
} from "viem";
import { kycRegistryAbi } from "../../packages/abis/src/index.ts";
import type { Admission } from "./sequencer.ts";

const logAbi = parseAbi([
  "function signer() view returns (address)",
  "function lastSeq() view returns (uint64)",
  "function lastHash() view returns (bytes32)",
  "function commit(uint64,uint64,bytes32)",
  "event Committed(uint64 fromSeq,uint64 toSeq,bytes32 headHash)",
]);
export class RpcError extends Error {
  code: number;
  data?: unknown;
  constructor(error: { code: number; message: string; data?: unknown }) {
    super(error.message);
    this.code = error.code;
    this.data = error.data;
  }
}
export type OpConfig = {
  url: string;
  genesis: Hex;
  receiptLog: Address;
  start: number;
};
type Header = {
  number: Hex;
  timestamp: Hex;
  hash: Hex;
  gasLimit: Hex;
  baseFeePerGas: Hex;
};
type Receipt = {
  blockHash: Hex;
  blockNumber: Hex;
  transactionIndex: Hex;
  transactionHash: Hex;
};
async function rpc<T>(
  url: string,
  method: string,
  params: unknown[] = [],
): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(4000),
  });
  assert(response.ok, "OP RPC unavailable");
  const reply = await response.json();
  if (reply.error) throw new RpcError(reply.error);
  assert(reply.id === 1 && "result" in reply);
  return reply.result;
}

export async function openOp(
  config: OpConfig,
  chainId: number,
  registry: Address,
  signer: LocalAccount,
) {
  async function leader() {
    if (config.url !== "ha") return config.url;
    const flags = await Promise.all(
      [1, 2, 3].map(async (id) =>
        rpc<boolean>(
          `http://op-conductor-${id}:8547`,
          "conductor_leader",
        ).catch(() => false),
      ),
    );
    assert.equal(flags.filter(Boolean).length, 1, "No unique OP leader");
    return `http://op-reth-${flags.indexOf(true) + 1}:8545`;
  }
  let url = await leader();
  const request = <T>(method: string, ...params: unknown[]) =>
    rpc<T>(url, method, params);
  const block = (tag: string) =>
    request<Header>("eth_getBlockByNumber", tag, false);
  async function check(endpoint: string) {
    assert.equal(Number(await rpc(endpoint, "eth_chainId")), chainId);
    assert.equal(
      (await rpc<Header>(endpoint, "eth_getBlockByNumber", ["0x0", false]))
        .hash,
      config.genesis,
    );
    const fn = { abi: logAbi, functionName: "signer" } as const;
    const data = await rpc<Hex>(endpoint, "eth_call", [
      { to: config.receiptLog, data: encodeFunctionData(fn) },
      "latest",
    ]);
    assert.equal(
      decodeFunctionResult({ ...fn, data }),
      signer.address,
      "OP receipt signer mismatch",
    );
  }
  await check(url);
  const call = (to: Address, data: Hex, tag = "latest") =>
    request<Hex>("eth_call", { to, data }, tag);
  const nonce = async (address: Address, tag: string) =>
    Number(await request<Hex>("eth_getTransactionCount", address, tag));
  async function account(address: Address) {
    const fn = {
      abi: kycRegistryAbi,
      functionName: "isActive",
      args: [address],
    } as const;
    const [balance, count, eligible] = await Promise.all([
      request<Hex>("eth_getBalance", address, "latest"),
      nonce(address, "latest"),
      call(registry, encodeFunctionData(fn)),
    ]);
    return {
      balance,
      nonce: count,
      eligible: decodeFunctionResult({ ...fn, data: eligible }),
      code: "0x" as Hex,
    };
  }
  async function canonical(hash: Hex) {
    const receipt = await request<Receipt | null>(
      "eth_getTransactionReceipt",
      hash,
    );
    if (
      !receipt ||
      receipt.transactionHash !== hash ||
      (await block(receipt.blockNumber))?.hash !== receipt.blockHash
    )
      return null;
    return receipt;
  }
  async function wait(hash: Hex, timeout: number) {
    const end = Date.now() + timeout;
    for (;;) {
      const receipt = await canonical(hash);
      if (
        receipt &&
        BigInt(receipt.blockNumber) <=
          BigInt((await block("finalized")).number) &&
        (await block(receipt.blockNumber)).hash === receipt.blockHash
      )
        return receipt;
      if (Date.now() >= end) return null;
      await sleep(300);
    }
  }
  async function commitments(height: number, limit: number) {
    const result = [];
    for (let end = height; end >= config.start && result.length < limit; ) {
      const from = Math.max(config.start, end - 1999);
      const logs = await request<
        {
          topics: [Hex, ...Hex[]];
          data: Hex;
          blockNumber: Hex;
          blockHash: Hex;
        }[]
      >("eth_getLogs", {
        address: config.receiptLog,
        fromBlock: toHex(from),
        toBlock: toHex(end),
      });
      for (const row of logs.reverse()) {
        const { args } = decodeEventLog({
          abi: logAbi,
          data: row.data,
          topics: row.topics,
        });
        result.push({
          blockNumber: BigInt(row.blockNumber).toString(),
          blockHash: row.blockHash,
          args: {
            fromSeq: String(args.fromSeq),
            toSeq: String(args.toSeq),
            headHash: args.headHash,
          },
        });
      }
      end = from - 1;
    }
    return result.slice(0, limit);
  }
  let nextCommit = 0;
  async function commit(entries: Admission[], through: number) {
    if (!through || Date.now() < nextCommit) return;
    nextCommit = Date.now() + 10000;
    const head = await block("latest");
    const field = async (name: "lastSeq" | "lastHash") =>
      call(
        config.receiptLog,
        encodeFunctionData({ abi: logAbi, functionName: name }),
        head.number,
      );
    const last = Number(await field("lastSeq"));
    assert(last <= entries.length, "Lost OP receipt history");
    if (last)
      assert.equal(await field("lastHash"), entries[last - 1].entryHash);
    if (last >= through) return;
    const n = await nonce(signer.address, head.number);
    if (n !== (await nonce(signer.address, "pending"))) return;
    const raw = await signer.signTransaction({
      chainId,
      type: "eip1559",
      nonce: n,
      to: config.receiptLog,
      gas: 150000n,
      maxFeePerGas: 2n * BigInt(head.baseFeePerGas) + 1n,
      maxPriorityFeePerGas: 1n,
      data: encodeFunctionData({
        abi: logAbi,
        functionName: "commit",
        args: [
          BigInt(last + 1),
          BigInt(through),
          entries[through - 1].entryHash,
        ],
      }),
    });
    assert.equal(await request("eth_sendRawTransaction", raw), keccak256(raw));
  }
  let last: Receipt | undefined;
  let retry = 0;
  let cursor = 0;
  async function pump(
    entries: Admission[],
    positions: Map<Hex, { height: number; index: number }>,
  ) {
    const endpoint = await leader();
    if (endpoint !== url) {
      await check(endpoint);
      url = endpoint;
      retry = 0;
    }
    // An unsafe inclusion may disappear on L1 derivation or conductor failover.
    if (last && (await block(last.blockNumber))?.hash !== last.blockHash) {
      positions.clear();
      cursor = 0;
      last = undefined;
      retry = 0;
    }
    while (cursor < entries.length) {
      const entry = entries[cursor];
      const receipt = await canonical(entry.txHash);
      if (!receipt) {
        if (Date.now() >= retry) {
          retry = Date.now() + 3000;
          try {
            assert.equal(
              await request("eth_sendRawTransaction", entry.raw),
              entry.txHash,
            );
          } catch (error) {
            if (
              !(
                error instanceof RpcError &&
                /already known|already imported/i.test(error.message)
              )
            )
              throw error;
          }
        }
        break;
      }
      if (last)
        assert(
          Number(receipt.blockNumber) > Number(last.blockNumber) ||
            (receipt.blockHash === last.blockHash &&
              Number(receipt.transactionIndex) > Number(last.transactionIndex)),
          "OP receipt order conflict",
        );
      positions.set(entry.txHash, {
        height: Number(receipt.blockNumber),
        index: Number(receipt.transactionIndex),
      });
      last = receipt;
      cursor++;
      retry = 0;
    }
    await commit(entries, cursor);
    return cursor;
  }
  return { block, request, account, call, wait, commitments, pump };
}
