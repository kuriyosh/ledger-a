import { logService } from "@ledgera/shared/server";
import { bytesToHex, type Hex } from "viem";
import type { Swap, SwapStore } from "./db/swaps.ts";
import { type TransferStore, transferBytes } from "./db/transfers.ts";
import type { sequencerRelay } from "./sequencer-relay.ts";
import type { swapChain } from "./swap-chain.ts";

type Chain = ReturnType<typeof swapChain>;
type Sequencer = ReturnType<typeof sequencerRelay>;
type Position = { blockNumber: bigint; blockHash: Hex };
const now = () => Math.floor(Date.now() / 1000);
const batchSize = 50;

function view(row: Swap) {
  return {
    id: row.id,
    quote: row.quote,
    status: row.status,
    txHash: row.txHash && bytesToHex(row.txHash),
    submittedTxHash: row.submittedTxHash && bytesToHex(row.submittedTxHash),
    receiptSeq: row.receiptSeq?.toString() ?? null,
    blockNumber: row.blockNumber?.toString() ?? null,
    blockHash: row.blockHash && bytesToHex(row.blockHash),
    errorCode: row.errorCode,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function swapService(
  store: Pick<
    SwapStore,
    "submit" | "get" | "list" | "recordExpired" | "pending" | "update"
  >,
  wallets: Pick<TransferStore, "signer">,
  chain: Chain,
  sequencer: Sequencer,
) {
  let cursor: string | undefined;

  async function settle(
    row: Swap,
    tracked: (position: Position) => Promise<boolean>,
  ) {
    const requests = row.forwardRequests;
    const fill = requests?.[1];
    if (
      !requests ||
      !fill ||
      row.forwardNonce === null ||
      row.forwardFirstBlock === null
    )
      throw new Error("Swap has no retained forward requests");
    const lookup = (hash: Hex) => chain.receipt(hash, row.quote, requests);

    async function confirm(
      receipt: NonNullable<Awaited<ReturnType<typeof lookup>>>,
    ) {
      if (!(await tracked(receipt))) return;
      await store.update(row, {
        status: receipt.filled ? "confirmed" : "failed",
        txHash: transferBytes(receipt.transactionHash),
        blockNumber: receipt.blockNumber,
        blockHash: transferBytes(receipt.blockHash),
        errorCode: receipt.filled ? null : "SWAP_EFFECT_MISSING",
      });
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
      await store.update(row, {
        status: "failed",
        blockNumber: receipt.blockNumber,
        blockHash: transferBytes(receipt.blockHash),
        errorCode: row.simulationError ?? "REVERTED",
      });
      return "observed";
    }

    const state = await chain.finalizedRequest(
      fill,
      row.forwardNonce + 1n,
      row.forwardFirstBlock,
    );
    if (state?.status === "expired") {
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
    const used = await chain.nonce(fill.from);
    return used > row.forwardNonce ? "observed" : "open";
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
      const signer = await wallets.signer(row.customerId);
      const plan = await chain.plan(
        signer,
        row.quote,
        bytesToHex(row.makerSignature),
      );
      const retained = await store.update(row, {
        forwardRequests: plan.requests,
        forwardNonce: plan.nonce,
        forwardFirstBlock: plan.firstBlock,
        firstReceiptSeq: (await sequencer.head()) + 1n,
      });
      if (!retained || retained.firstReceiptSeq === null) return;
      row = retained;
      requests = plan.requests;
      first = retained.firstReceiptSeq;
      fresh = true;
    }
    let result: Awaited<ReturnType<Sequencer["forward"]>> | undefined = fresh
      ? undefined
      : await sequencer.find(requests, first);
    if (!result && !fresh && (await settle(row, tracked)) !== "open") return;
    if (row.forwardNonce === null) throw Error("Missing nonce");
    result ??= await sequencer.forward(requests, row.id, row.forwardNonce);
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
    fills: chain.fills,
    async submit(customerId: string, id: string, requestId: string) {
      const row = await store.submit(customerId, id, now(), requestId);
      if (row.status === "submitted" && !row.txHash && !row.forwardRequests)
        await process(row, async () => false).catch(() => {});
      return view(await store.get(customerId, id));
    },
    async get(customerId: string, id: string) {
      return view(await store.get(customerId, id));
    },
    async list(customerId: string, limit: number) {
      return (await store.list(customerId, limit)).map(view);
    },
    async sweep(
      tracked: (position: Position) => Promise<boolean>,
      signal: AbortSignal,
    ) {
      await store.recordExpired(now());
      const pending = await store.pending(cursor, batchSize);
      cursor = pending.length === batchSize ? pending.at(-1)?.id : undefined;
      for (const row of pending) {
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
    },
  };
}
