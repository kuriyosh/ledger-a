import { ledgerForwarderAbi } from "@ledgera/abis";
import { ServiceError } from "@ledgera/shared/errors";
import {
  type Address,
  BaseError,
  createPublicClient,
  decodeFunctionData,
  encodeFunctionData,
  type Hex,
  http,
  keccak256,
  type LocalAccount,
  parseTransaction,
  RpcRequestError,
  type TransactionSerialized,
} from "viem";
import { z } from "zod";
import type { ForwardPayload } from "./db/transfers.ts";

const hash = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .transform((value) => value.toLowerCase() as Hex);
const seq = z
  .string()
  .regex(/^[0-9]{1,19}$/)
  .transform(BigInt);
const receipt = z.object({ seq, txHash: hash });
const log = z.object({
  entries: z
    .array(
      z.object({
        seq,
        txHash: hash,
        rawTx: z.string().regex(/^0x(?:[a-fA-F0-9]{2})+$/),
        forwardStatus: z.enum(["queued", "forwarded", "rejected"]),
        source: z.string(),
      }),
    )
    .max(1000),
});
type Accepted = {
  status: "accepted";
  txHash: Hex;
  seq: bigint;
};
type Rejected = {
  status: "rejected";
  code: string;
  receipt?: z.infer<typeof receipt>;
};
type ForwardCommands = ForwardPayload | ForwardPayload[];

type RelayResult = Accepted | Rejected | { status: "unavailable" };

export function matchesForwardCall(data: Hex, request: ForwardCommands) {
  try {
    const decoded = decodeFunctionData({ abi: ledgerForwarderAbi, data });
    if (
      decoded.functionName !== "execute" &&
      decoded.functionName !== "executeAll" &&
      decoded.functionName !== "executeBatch"
    )
      return false;
    if (Array.isArray(request) && decoded.functionName !== "executeAll")
      return false;
    const operations =
      decoded.functionName === "execute" ? [decoded.args[0]] : decoded.args[0];
    const match = (
      operation: (typeof operations)[number],
      target: ForwardPayload,
    ) =>
      operation.from.toLowerCase() === target.from.toLowerCase() &&
      operation.to.toLowerCase() === target.to.toLowerCase() &&
      operation.signature.toLowerCase() === target.signature.toLowerCase() &&
      operation.data.toLowerCase() === target.data.toLowerCase() &&
      operation.value === BigInt(target.value) &&
      operation.gas === BigInt(target.gas) &&
      operation.deadline === target.deadline;
    return Array.isArray(request)
      ? operations.length === request.length &&
          operations.every((operation, index) => {
            const target = request[index];
            return target !== undefined && match(operation, target);
          })
      : operations.some((operation) => match(operation, request));
  } catch {
    return false;
  }
}

function matches(
  raw: string,
  hash: Hex,
  forwarder: Address,
  request: ForwardCommands,
) {
  try {
    const serialized = raw as TransactionSerialized;
    const signed = parseTransaction(serialized);
    if (
      signed.to?.toLowerCase() !== forwarder.toLowerCase() ||
      signed.data === undefined ||
      !matchesForwardCall(signed.data, request)
    )
      return false;
    if (keccak256(serialized) !== hash)
      throw new ServiceError(
        "SEQUENCER_LOG_INVALID",
        "Sequencer transaction hash differs from its raw transaction",
        503,
      );
    return true;
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    return false;
  }
}

export function sequencerRelay(
  url: string,
  chainId: number,
  forwarder: Address,
  relayer: LocalAccount,
) {
  const client = createPublicClient({
    transport: http(url, { retryCount: 0 }),
    cacheTime: 0,
  });
  const { head, find } = receiptHistory(url, forwarder);
  let tail = Promise.resolve();
  async function send(payload: ForwardCommands): Promise<RelayResult> {
    const requests = (Array.isArray(payload) ? payload : [payload]).map(
      (p) => ({ ...p, gas: BigInt(p.gas), value: BigInt(p.value) }),
    );
    const data = Array.isArray(payload)
      ? encodeFunctionData({
          abi: ledgerForwarderAbi,
          functionName: "executeAll",
          args: [requests],
        })
      : encodeFunctionData({
          abi: ledgerForwarderAbi,
          functionName: "execute",
          args: [requests[0]],
        });
    const requested = requests.reduce((sum, p) => sum + p.gas, 0n);
    const gas =
      (64n * requested + 62n) / 63n +
      21000n +
      100000n * BigInt(requests.length) +
      40n * BigInt((data.length - 2) / 2);
    if (gas > 60000000n)
      return { status: "rejected", code: "GAS_LIMIT_TOO_HIGH" };
    try {
      await client.call({ account: relayer.address, to: forwarder, gas, data });
    } catch (error) {
      const cause =
        error instanceof BaseError
          ? error.walk((e) => e instanceof RpcRequestError)
          : undefined;
      if (!(cause instanceof RpcRequestError) || cause.code !== 3) throw error;
      return { status: "rejected", code: "REVERTED" };
    }
    const nonce = await client.getTransactionCount({
      address: relayer.address,
      blockTag: "pending",
    });
    const raw = await relayer.signTransaction({
      type: "eip1559",
      to: forwarder,
      data,
      gas,
      nonce,
      chainId,
      maxPriorityFeePerGas: 1n,
      maxFeePerGas: 100_000_000_000n,
    });
    const response = await fetch(new URL("/rpc", url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(18000),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "ledgera_sendRawTransaction",
        params: [raw],
      }),
    });
    const reply = z
      .object({ result: z.object({ receipt }) })
      .safeParse(await response.json());
    if (!reply.success || reply.data.result.receipt.txHash !== keccak256(raw))
      return { status: "unavailable" };
    return {
      status: "accepted",
      ...reply.data.result.receipt,
    };
  }
  return {
    head,
    find,
    forward(payload: ForwardCommands) {
      const result = tail
        .then(() => send(payload))
        .catch(() => ({ status: "unavailable" }) as const);
      tail = result.then(() => {});
      return result;
    },
  };
}

export function receiptHistory(
  url: string,
  forwarder: Address,
  requestHttp = fetch,
) {
  async function request(path: string): Promise<unknown> {
    const response = await requestHttp(new URL(path, url), {
      signal: AbortSignal.timeout(18_000),
    });
    if (!response.ok)
      throw new ServiceError(
        "SEQUENCER_UNAVAILABLE",
        "Could not read the receipt log",
        503,
      );
    return response.json();
  }

  async function head() {
    return z.object({ seq }).parse(await request("/v1/log/head")).seq;
  }

  return {
    head,
    async find(
      payload: ForwardCommands,
      from: bigint,
    ): Promise<Accepted | Rejected | undefined> {
      const through = await head();
      let cursor = from;
      let best: Accepted | Rejected | undefined;
      while (cursor <= through) {
        const result = await request(`/v1/log?fromSeq=${cursor}&limit=1000`);
        const page = log.parse(result).entries;
        if (!page.length)
          throw new ServiceError(
            "SEQUENCER_LOG_INVALID",
            "Sequencer log is incomplete",
            503,
          );
        for (const entry of page) {
          if (entry.seq !== cursor)
            throw new ServiceError(
              "SEQUENCER_LOG_INVALID",
              "Sequencer log has a sequence gap",
              503,
            );
          cursor = entry.seq + 1n;
          if (entry.seq > through) return best;
          if (
            entry.source !== "sequencer" ||
            !matches(entry.rawTx, entry.txHash, forwarder, payload)
          )
            continue;
          const receipt = { txHash: entry.txHash, seq: entry.seq };
          if (entry.forwardStatus === "forwarded")
            return { status: "accepted", ...receipt };
          if (entry.forwardStatus !== "rejected")
            best = { status: "accepted", ...receipt };
          else if (!best)
            best = { status: "rejected", code: "FORWARD_REJECTED", receipt };
        }
      }
      return best;
    },
  };
}
