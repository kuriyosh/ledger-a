import type { Hex } from "viem";
import { z } from "zod";
import { ServiceError } from "./errors.ts";

export type RawSequencerRequest = { txHash: Hex; rawTx: Hex };

const hexHash = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .transform((value) => value.toLowerCase() as Hex);
const sequencerReceipt = z.object({
  seq: z.string().regex(/^[1-9]\d{0,19}$/),
  txHash: hexHash,
  forwardStatus: z.enum(["queued", "forwarded", "rejected"]),
});
const sequencerReply = z.union([
  z.object({
    result: z.object({ txHash: hexHash, receipt: sequencerReceipt }),
  }),
  z.object({
    error: z.object({
      data: z.object({ reason: z.string() }).optional(),
    }),
  }),
]);
const definiteRejection = new Set([
  "INVALID_TX",
  "WRONG_CHAIN_ID",
  "MAX_FEE_TOO_LOW",
  "GAS_LIMIT_TOO_HIGH",
  "NONCE_GAP",
  "INSUFFICIENT_FUNDS",
  "SENDER_NOT_ALLOWED",
]);

function sequencerUnavailable() {
  return new ServiceError(
    "SEQUENCER_UNAVAILABLE",
    "Sequencer could not confirm the transaction",
    503,
  );
}

export function rawSequencer(sequencerUrl: string, requestHttp = fetch) {
  async function request(
    path: string,
    init?: RequestInit,
    allowMissing = false,
  ) {
    try {
      const result = await requestHttp(new URL(path, sequencerUrl), {
        ...init,
        signal: AbortSignal.timeout(18_000),
      });
      if (allowMissing && result.status === 404) return undefined;
      if (!result.ok) throw sequencerUnavailable();
      return await result.json();
    } catch {
      throw sequencerUnavailable();
    }
  }
  async function statusOf(hash: Hex) {
    const body = await request(`/v1/receipts/${hash}`, undefined, true);
    if (body === undefined) return "missing" as const;
    const stored = sequencerReceipt.safeParse(body);
    if (!stored.success || stored.data.txHash !== hash)
      throw sequencerUnavailable();
    return stored.data.forwardStatus === "rejected"
      ? ("rejected" as const)
      : ("accepted" as const);
  }

  return {
    async submit(
      pending: RawSequencerRequest,
    ): Promise<"accepted" | "rejected" | "nonce_used"> {
      const response = sequencerReply.safeParse(
        await request("/rpc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: pending.txHash,
            method: "ledgera_sendRawTransaction",
            params: [pending.rawTx],
          }),
        }),
      );
      if (!response.success) throw sequencerUnavailable();
      if ("result" in response.data) {
        if (
          response.data.result.txHash !== pending.txHash ||
          response.data.result.receipt.txHash !== pending.txHash
        ) {
          throw sequencerUnavailable();
        }
        return response.data.result.receipt.forwardStatus === "rejected"
          ? "rejected"
          : "accepted";
      }
      const reason = response.data.error.data?.reason;
      if (reason === "NONCE_TOO_LOW") return "nonce_used";
      if (
        reason === "DUPLICATE_TX" ||
        (reason && definiteRejection.has(reason))
      ) {
        const recorded = await statusOf(pending.txHash);
        if (recorded !== "missing") return recorded;
        if (reason !== "DUPLICATE_TX") return "rejected";
      }
      throw sequencerUnavailable();
    },
  };
}
