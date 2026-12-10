import { setTimeout } from "node:timers/promises";
import type { openDatabase } from "@ledgera/shared/db";
import { logService } from "@ledgera/shared/server";
import { type Address, bytesToHex, getAddress, type Hex } from "viem";
import type { registryChain } from "./chain.ts";
import {
  type Transfer,
  type TransferStore,
  transferBytes,
  transferJson,
} from "./db/transfers.ts";
import type { swapService } from "./swaps.ts";
import type { transferChain } from "./transfer-chain.ts";
import type { transferGateway } from "./transfer-gateway.ts";

import type { travelRuleService } from "./travel-rules.ts";

type Chain = ReturnType<typeof transferChain>;
type Gateway = ReturnType<typeof transferGateway>;
type Registry = Pick<ReturnType<typeof registryChain>, "receipt">;
type Travel = Pick<
  ReturnType<typeof travelRuleService>,
  "advance" | "approval" | "begin" | "report"
>;

export function transferService(
  store: TransferStore,
  chain: Chain,
  gateway: Gateway,
  registry: Registry,
  travelRule: Travel,
  exclusive: Awaited<ReturnType<typeof openDatabase>>["exclusive"],
  swaps?: Pick<ReturnType<typeof swapService>, "fills" | "sweep">,
) {
  const batchSize = 50;
  let cursor: string | undefined;

  async function tracked(position: { blockNumber: bigint; blockHash: Hex }) {
    const known = await store.trackedBlock(position.blockNumber);
    if (!known) {
      if (
        chain.isAnvil ||
        (await chain.block({ blockTag: "finalized" })).number <
          position.blockNumber
      )
        return false;
    } else if (known.hash !== position.blockHash) {
      return false;
    }
    return (
      (await chain.block({ blockNumber: position.blockNumber })).hash ===
      position.blockHash
    );
  }

  function tokenSymbol(row: Transfer) {
    const token = bytesToHex(row.token).toLowerCase();
    return Object.entries(chain.tokens).find(
      ([, address]) => address.toLowerCase() === token,
    )?.[0];
  }

  function view(row: Transfer) {
    const symbol = tokenSymbol(row);
    if (!symbol) throw new Error("Unknown token in transfer record");
    return transferJson(row, symbol);
  }

  async function resolveInclusion(row: Transfer) {
    const request = row.forwardRequest;
    if (!request || row.forwardNonce === null || row.forwardFirstBlock === null)
      throw new Error("Transfer has no stored Forwarder nonce or request");

    const nonce = row.forwardNonce;
    const evidence = (hash: Hex) =>
      chain.execution(
        hash,
        request,
        bytesToHex(row.counterpartyAddress),
        row.amount,
        nonce,
      );
    async function confirm(
      result: NonNullable<Awaited<ReturnType<typeof evidence>>>,
    ) {
      if (!(await tracked(result))) return false;
      const confirmed =
        result.status === "success" && result.logIndex !== undefined;
      await store.update(row, {
        status: confirmed ? "confirmed" : "failed",
        txHash: transferBytes(result.transactionHash),
        blockNumber: result.blockNumber,
        blockHash: transferBytes(result.blockHash),
        logIndex: result.logIndex ?? null,
        errorCode: confirmed ? null : "TRANSFER_EFFECT_MISSING",
      });
      return true;
    }

    const receipt = row.txHash
      ? await evidence(bytesToHex(row.txHash))
      : undefined;
    if (receipt?.matches && receipt.executed && receipt.status === "success")
      return confirm(receipt);

    const reverted =
      receipt?.matches &&
      receipt.status === "reverted" &&
      (await tracked(receipt))
        ? receipt
        : undefined;
    const failedPosition = reverted
      ? {
          blockNumber: reverted.blockNumber,
          blockHash: transferBytes(reverted.blockHash),
          errorCode: row.simulationError ?? "REVERTED",
        }
      : undefined;
    if (failedPosition && row.blockNumber === null) {
      await store.update(row, failedPosition);
      return false;
    }

    const state = await chain.finalizedRequest(
      request,
      nonce,
      row.forwardFirstBlock,
    );
    if (state?.status === "consumed") {
      const actual =
        state.hash === receipt?.transactionHash
          ? receipt
          : await evidence(state.hash);
      if (!actual || actual.blockHash !== state.blockHash) return false;
      if (actual.executed && actual.status === "success")
        return confirm(actual);
      logService(
        "vasp",
        "error",
        "Finalized Forwarder event was not found in its receipt",
        null,
        {
          id: row.id,
          txHash: state.hash,
          blockHash: state.blockHash,
        },
      );
      return false;
    }
    if (state?.status === "expired") {
      await store.update(row, {
        status: "failed",
        errorCode:
          row.errorCode ??
          (row.simulationError === "FORWARD_REJECTED"
            ? row.simulationError
            : "FORWARD_REQUEST_EXPIRED"),
        ...failedPosition,
      });
      return true;
    }
    return false;
  }

  async function route(row: Transfer) {
    if (row.status === "submitted") {
      await resolveInclusion(row);
      return;
    }
    if (row.status === "tr_pending") return travelRule.advance(row);
    let requested = row.forwardRequest;
    let initial = row.firstGatewaySeq;
    let fresh = false;
    if (!requested || initial === null) {
      const signer = await store.signer(row.customerId);
      const counterparty = getAddress(bytesToHex(row.counterpartyAddress));
      const token = getAddress(bytesToHex(row.token));
      let vaspId = row.counterpartyVaspId ?? undefined;
      if (row.status === "created" && !row.skipChecks) {
        const recipient = await chain.recipient(counterparty);
        if (!recipient.eligible) {
          await store.update(row, {
            status: "failed",
            errorCode: "BENEFICIARY_NOT_ELIGIBLE",
          });
          return;
        }
        vaspId = recipient.vaspId;
        if (await chain.needsTravelRule(signer.address, counterparty)) {
          if (row.beneficiaryName) await travelRule.begin(row, vaspId);
          else
            await store.update(row, {
              status: "failed",
              errorCode: "BENEFICIARY_NAME_REQUIRED",
              counterpartyVaspId: vaspId,
            });
          return;
        }
      }
      const approval =
        row.status === "tr_approved"
          ? await travelRule.approval(row)
          : undefined;
      if (row.status === "tr_approved" && !approval) return;
      const plan = await chain.plan(
        signer,
        token,
        counterparty,
        row.amount,
        approval,
      );
      requested = plan.request;
      initial = (await gateway.head()) + 1n;
      const retained = await store.update(row, {
        forwardRequest: requested,
        firstGatewaySeq: initial,
        forwardNonce: plan.nonce,
        forwardFirstBlock: plan.firstBlock,
        counterpartyVaspId: vaspId,
      });
      if (!retained) return;
      row = retained;
      fresh = true;
    }
    let result: Awaited<ReturnType<Gateway["forward"]>> | undefined = !fresh
      ? await gateway.find(requested, initial)
      : undefined;
    if (!result && !fresh && (await resolveInclusion(row))) return;
    result ??= await gateway.forward(requested, row.submitOnRevert);
    if (result.status === "rejected" && !result.receipt)
      result = (await gateway.find(requested, initial)) ?? result;
    if (result.status === "unavailable") return;
    if (result.status === "rejected" && !result.receipt) {
      await store.update(row, { status: "failed", errorCode: result.code });
      return;
    }

    const recorded = result.status === "accepted" ? result : result.receipt;
    if (!recorded) throw new Error("Missing Gateway Receipt");
    await store.update(row, {
      status: "submitted",
      txHash: transferBytes(recorded.txHash),
      gatewayTxHash: transferBytes(recorded.txHash),
      gatewaySeq: recorded.seq,
      simulationError:
        result.status === "accepted" ? result.simulationError : result.code,
    });
  }

  async function track() {
    const latest = await chain.block({ blockTag: "latest" });
    const former = await store.trackedTip();
    if (former && latest.number < former.number) {
      const known = await store.trackedBlock(latest.number);
      if (!known || known.hash === latest.hash) return;
    }
    let checkpoint = former;
    while (checkpoint) {
      if (
        checkpoint.number <= latest.number &&
        (await chain.block({ blockNumber: checkpoint.number })).hash ===
          checkpoint.hash
      )
        break;
      checkpoint = await store.trackedBlock(checkpoint.number - 1n);
    }
    const base = checkpoint?.number ?? chain.startBlock - 1n;
    if (former && former.number !== checkpoint?.number)
      await store.rewind(base);
    const maximum = base + 32n;
    const end = latest.number < maximum ? latest.number : maximum;
    let parent: Hex | undefined = checkpoint?.hash;
    for (let number = base + 1n; number <= end; number++) {
      const block =
        number === latest.number
          ? latest
          : await chain.block({ blockNumber: number });
      if (parent && block.parentHash !== parent)
        throw new Error("L2 changed while scanning transfers");
      const [incoming, fills] = await Promise.all([
        chain.events(block.hash),
        swaps?.fills(block.hash),
      ]);
      await store.saveBlock(block, incoming, fills);
      parent = block.hash;
    }
    if (!chain.isAnvil) {
      const finalized = await chain.block({ blockTag: "finalized" });
      await store.prune(finalized.number < end ? finalized.number : end);
    }
  }

  async function sweep(signal: AbortSignal) {
    try {
      await track();
      for (const wallet of await store.orphanedWallets()) {
        const check = await registry.receipt(wallet.hash);
        if (check?.success && (await tracked(check)))
          await store.restoreWallet(wallet.id, wallet.hash, check);
      }
    } catch (error) {
      if (!signal.aborted)
        logService("vasp", "error", "Transfer scan did not advance", null, {
          errorName: error instanceof Error ? error.name : "Error",
        });
    }

    const pending = await store.pending(cursor, batchSize);
    cursor = pending.length === batchSize ? pending.at(-1)?.id : undefined;
    for (const item of pending) {
      signal.throwIfAborted();
      try {
        await route(item);
      } catch (error) {
        logService("vasp", "error", "Transfer did not advance", null, {
          id: item.id,
          errorName: error instanceof Error ? error.name : "Error",
        });
      }
    }
  }

  async function poll(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await exclusive("transfer-reconcile", async () => {
          await sweep(signal);
          if (!signal.aborted) await swaps?.sweep(tracked, signal);
          if (!signal.aborted) await travelRule.report();
        });
      } catch (error) {
        if (!signal.aborted)
          logService("vasp", "error", "Transfer worker did not advance", null, {
            errorName: error instanceof Error ? error.name : "Error",
          });
      }
      await setTimeout(2_000, undefined, { signal }).catch(() => {});
    }
  }

  return {
    async create(
      id: string,
      command: {
        to: Address;
        symbol: keyof Chain["tokens"];
        amount: bigint;
        beneficiaryName?: Transfer["beneficiaryName"];
        skipChecks: boolean;
        submitOnRevert: boolean;
      },
    ) {
      return view(
        await store.create(id, {
          ...command,
          token: chain.tokens[command.symbol],
        }),
      );
    },
    async list(id: string, limit: number) {
      return (await store.list(id, limit)).map(view);
    },
    async history(limit: number, before?: string) {
      const rows = await store.history(limit + 1, before);
      const page = rows.slice(0, limit);
      return {
        transfers: page.map(({ transfer, walletAddress }) => ({
          ...transferJson(
            transfer,
            tokenSymbol(transfer) ?? getAddress(bytesToHex(transfer.token)),
          ),
          customerId: transfer.customerId,
          walletAddress: walletAddress && getAddress(bytesToHex(walletAddress)),
        })),
        nextCursor: rows.length > limit ? page[limit - 1].transfer.id : null,
      };
    },
    async get(customerId: string, id: string) {
      return view(await store.get(customerId, id));
    },
    poll,
  };
}
