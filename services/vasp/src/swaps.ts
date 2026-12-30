import { logService } from "@ledgera/shared/server";
import { bytesToHex, type Hex } from "viem";
import type { Swap, SwapQueue, SwapStore } from "./db/swaps.ts";
import { type TransferStore, transferBytes } from "./db/transfers.ts";
import type { sequencerRelay } from "./sequencer-relay.ts";
import type { swapChain } from "./swap-chain.ts";

type Chain = ReturnType<typeof swapChain>;
type Sequencer = ReturnType<typeof sequencerRelay>;
type Position = { blockNumber: bigint; blockHash: Hex };
const now = () => Math.floor(Date.now() / 1000);

export function swapService(
  store: Pick<SwapStore, "recordExpired" | "pending" | "update" | "prepare">,
  wallets: Pick<TransferStore, "signer">,
  chain: Chain,
  sequencer: Sequencer,
  travel: Pick<
    ReturnType<typeof import("./travel-rules.ts").travelRuleService>,
    "exchangeApprovalExpiry"
  >,
  ownId: number,
) {
  const cursors: Partial<Record<SwapQueue, string>> = {};
  const unsigned: SwapQueue[] = ["local", "remote"];
  async function settle(
    row: Swap,
    tracked: (position: Position) => Promise<boolean>,
  ) {
    const requests = row.forwardRequests;
    const fill = requests?.at(-1);
    if (!requests || !fill || row.forwardFirstBlock === null)
      throw new Error("Swap has no retained forward requests");
    const lookup = (hash: Hex) => chain.receipt(hash, row.quote, requests);

    async function confirm(
      receipt: NonNullable<Awaited<ReturnType<typeof lookup>>>,
    ) {
      if (!(await tracked(receipt))) return;
      await store.update(
        row,
        {
          status: receipt.filled ? "confirmed" : "failed",
          settledIn: receipt.settledIn,
          settledOut: receipt.settledOut,
          txHash: transferBytes(receipt.transactionHash),
          blockNumber: receipt.blockNumber,
          blockHash: transferBytes(receipt.blockHash),
          errorCode: receipt.filled ? null : "SWAP_EFFECT_MISSING",
        },
        receipt,
      );
    }

    const receipt = row.txHash
      ? await lookup(bytesToHex(row.txHash))
      : undefined;
    if (receipt?.status === "success" && receipt.filled) {
      await confirm(receipt);
      return "observed";
    }

    if (
      receipt?.status === "reverted" &&
      receipt.matches &&
      row.blockNumber === null &&
      (await tracked(receipt))
    ) {
      await store.update(
        row,
        {
          status: "failed",
          blockNumber: receipt.blockNumber,
          blockHash: transferBytes(receipt.blockHash),
          errorCode: row.simulationError ?? "REVERTED",
        },
        receipt,
      );
      return "observed";
    }

    const state = await chain.finalizedRequest(fill, row.forwardFirstBlock);
    if (state?.status === "expired") {
      if (!(await tracked(state))) return "observed";
      const absent = row.simulationError ?? "FORWARD_REQUEST_EXPIRED";
      await store.update(row, {
        status: "failed",
        errorCode: row.errorCode ?? absent,
      });
      return "observed";
    }
    if (state?.status === "consumed") {
      const actual =
        state.hash === receipt?.transactionHash
          ? receipt
          : await lookup(state.hash);
      if (actual?.status === "success" && actual.blockHash === state.blockHash)
        await confirm(actual);
      return "observed";
    }
    const used = await chain.chainHash(fill.from);
    return used !== fill.prevChainHash ? "observed" : "open";
  }

  async function process(
    row: Swap,
    tracked: (position: Position) => Promise<boolean>,
  ) {
    if (row.txHash) {
      if ((await sequencer.finality?.(bytesToHex(row.txHash)))?.excluded) {
        await store.update(row, { status: "failed", errorCode: "EXCLUDED" });
        return;
      }
      await settle(row, tracked);
      return;
    }
    let requests = row.forwardRequests;
    let first = row.firstReceiptSeq;
    let fresh = false;
    if (!requests || first === null) {
      if (row.quote.expiry <= now()) {
        await store.update(row, {
          status: "expired",
          errorCode: "QUOTE_EXPIRED",
        });
        return;
      }
      const requestId = row.requestId;
      if (!requestId) throw Error("Missing exchange request ID");
      const requiresApproval = row.quote.beneficiaryVaspId !== ownId;
      const approvalExpiry = requiresApproval
        ? await travel.exchangeApprovalExpiry(row)
        : undefined;
      if (requiresApproval && !approvalExpiry) {
        if (approvalExpiry === null)
          await store.update(row, {
            status: "failed",
            errorCode: "TRAVEL_RULE_REJECTED",
          });
        return;
      }
      const signer = await wallets.signer(row.customerId);
      const retained = await store.prepare(row, async () => {
        const funding = await chain.funding(row.quote);
        if (!funding.eligible)
          return {
            status: "failed",
            errorCode: "ACCOUNT_NOT_ELIGIBLE",
            funding,
          };
        if (funding.blocked)
          return { status: "failed", errorCode: "ACCOUNT_FROZEN", funding };
        if (funding.balance - funding.frozen < BigInt(row.quote.takerAmount))
          return {
            status: "failed",
            errorCode: "INSUFFICIENT_AVAILABLE_BALANCE",
            funding,
          };
        if (approvalExpiry != null && approvalExpiry <= now())
          return {
            status: "failed",
            errorCode: "TRAVEL_RULE_REJECTED",
            funding,
          };
        const plan = await chain.plan(
          signer,
          row.quote,
          requestId,
          approvalExpiry ?? undefined,
        );
        return {
          funding,
          forwardRequests: plan.requests,
          forwardFirstBlock: plan.firstBlock,
          firstReceiptSeq: (await sequencer.head()) + 1n,
        };
      });
      if (!retained || retained.firstReceiptSeq === null) return;
      row = retained;
      requests = retained.forwardRequests;
      if (!requests) return;
      first = retained.firstReceiptSeq;
      fresh = true;
    }
    let result: Awaited<ReturnType<Sequencer["forward"]>> | undefined = fresh
      ? undefined
      : await sequencer.find(requests, first);
    if (!result && !fresh && (await settle(row, tracked)) !== "open") return;
    result ??= await sequencer.forward(requests, row.id);
    if (result.status === "unavailable") return;
    if (result.status === "rejected" && !result.receipt) {
      await store.update(row, { status: "failed", errorCode: result.code });
      return;
    }
    const recorded = result.status === "accepted" ? result : result.receipt;
    if (!recorded) throw new Error("Missing Sequencer Receipt for swap");
    await store.update(row, {
      txHash: transferBytes(recorded.txHash),
      submittedTxHash: transferBytes(recorded.txHash),
      receiptSeq: recorded.seq,
      simulationError: result.status === "accepted" ? null : result.code,
    });
  }

  return {
    async sweep(
      tracked: (position: Position) => Promise<boolean>,
      signal: AbortSignal,
    ) {
      await store.recordExpired(now());
      async function advance(row: Swap) {
        signal.throwIfAborted();
        try {
          await process(row, tracked);
        } catch (error) {
          logService("vasp", "error", "Swap did not advance", null, {
            id: row.id,
            errorName: error instanceof Error ? error.name : "Error",
          });
        }
      }

      // Pending peer approvals do not change the swap row. Give each queue its own turn and cursor.
      for (const queue of ["signed", ...unsigned] as const) {
        const limit = queue === "remote" ? 8 : 100;
        const rows = await store.pending(queue, ownId, cursors[queue], limit);
        cursors[queue] = rows.length === limit ? rows.at(-1)?.id : undefined;
        if (queue === "remote") await Promise.all(rows.map(advance));
        else for (const row of rows) await advance(row);
      }
      unsigned.reverse();
    },
  };
}
