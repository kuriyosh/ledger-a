import { ledgerForwarderAbi } from "@ledgera/abis";
import { ServiceError } from "@ledgera/shared/errors";
import {
  type Address,
  decodeFunctionData,
  type Hex,
  keccak256,
  parseTransaction,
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
  forwarder: Address,
  intents: import("./intents.ts").IntentStore,
) {
  return {
    ...receiptHistory(url, forwarder),
    finality: intents.finality,
    forward: (
      payload: ForwardCommands,
      resource: string,
      nonce: bigint,
      makerNonce?: bigint,
    ): Promise<RelayResult> =>
      intents.forward(payload, resource, nonce, makerNonce),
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
