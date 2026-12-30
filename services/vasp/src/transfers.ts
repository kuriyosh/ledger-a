import { setTimeout } from "node:timers/promises";
import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import { logService } from "@ledgera/shared/server";
import { settlement } from "@ledgera/shared/settlement";
import {
  type Address,
  bytesToHex,
  getAddress,
  type Hex,
  zeroAddress,
} from "viem";
import {
  type Transfer,
  type TransferStore,
  transferBytes,
  transferJson,
} from "./db/transfers.ts";
import type { sequencerRelay } from "./sequencer-relay.ts";
import type { swapService } from "./swaps.ts";
import type { transferChain } from "./transfer-chain.ts";

import type { travelRuleService } from "./travel-rules.ts";

type Chain = ReturnType<typeof transferChain>;
type Sequencer = ReturnType<typeof sequencerRelay>;
type Travel = Pick<
  ReturnType<typeof travelRuleService>,
  "advance" | "approvalExpiry" | "begin" | "report"
>;

export function transferService(
  store: TransferStore,
  chain: Chain,
  sequencer: Sequencer,
  travelRule: Travel,
  exclusive: Awaited<ReturnType<typeof openDatabase>>["exclusive"],
  swaps?: Pick<ReturnType<typeof swapService>, "sweep">,
) {
  const batchSize = 50;
  let cursor: string | undefined;

  async function tracked(position: { blockNumber: bigint; blockHash: Hex }) {
    const { checkpoint } = await checkedTip();
    // 走査済みの先端より先で確定すると、次の走査までに起きた再編成を検出できない。
    if (!checkpoint || checkpoint.number < position.blockNumber) return false;
    const known = await store.trackedBlock(position.blockNumber);
    if (known && known.hash !== position.blockHash) return false;
    return (
      (await chain.block({ blockNumber: position.blockNumber })).hash ===
      position.blockHash
    );
  }

  function tokenSymbol(row: Transfer) {
    const token = bytesToHex(row.token).toLowerCase();
    if (chain.mockUsdc?.toLowerCase() === token) return "mockUsdc";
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
    if (!request || row.forwardFirstBlock === null)
      throw new Error("Transfer has no stored Forwarder request");

    const evidence = (hash: Hex) =>
      chain.execution(
        hash,
        request,
        bytesToHex(row.counterpartyAddress),
        row.amount,
      );
    function executionEvidence(
      receipt: NonNullable<Awaited<ReturnType<typeof evidence>>>,
    ) {
      const { gasUsed, effectiveGasPrice, transactionIndex, status } = receipt;
      return { gasUsed, effectiveGasPrice, transactionIndex, status };
    }
    async function confirm(
      result: NonNullable<Awaited<ReturnType<typeof evidence>>>,
    ) {
      if (!(await tracked(result))) return;
      const confirmed =
        result.status === "success" && result.logIndex !== undefined;
      await store.update(
        row,
        {
          status: confirmed ? "confirmed" : "failed",
          txHash: transferBytes(result.transactionHash),
          blockNumber: result.blockNumber,
          blockHash: transferBytes(result.blockHash),
          logIndex: result.logIndex ?? null,
          errorCode: confirmed ? null : "TRANSFER_EFFECT_MISSING",
        },
        executionEvidence(result),
      );
    }

    // 最新状態を取得
    const receipt = row.txHash
      ? await evidence(bytesToHex(row.txHash))
      : undefined;
    if (receipt?.matches && receipt.executed && receipt.status === "success")
      return confirm(receipt);

    const reverted =
      receipt?.matches && receipt.status === "reverted" ? receipt : undefined;
    if (reverted && !(await tracked(reverted))) return;
    const failedPosition = reverted
      ? {
          blockNumber: reverted.blockNumber,
          blockHash: transferBytes(reverted.blockHash),
          errorCode: row.simulationError ?? "REVERTED",
        }
      : undefined;
    if (reverted && failedPosition && row.blockNumber === null) {
      await store.update(
        row,
        { ...failedPosition, status: "failed" },
        executionEvidence(reverted),
      );
      return;
    }

    const state = await chain.finalizedRequest(request, row.forwardFirstBlock);
    if (state?.status === "consumed") {
      const actual =
        state.hash === receipt?.transactionHash
          ? receipt
          : await evidence(state.hash);
      if (!actual || actual.blockHash !== state.blockHash) return;
      if (actual.matches && actual.executed && actual.status === "success")
        return confirm(actual);
      logService(
        "vasp",
        "error",
        "Canonical Forwarder event was not found in its receipt",
        null,
        {
          id: row.id,
          txHash: state.hash,
          blockHash: state.blockHash,
        },
      );
      return;
    }
    if (state?.status === "expired") {
      if (!(await tracked(state))) return;
      await store.update(row, {
        status: "failed",
        errorCode:
          row.errorCode ??
          (row.simulationError === "FORWARD_REJECTED"
            ? row.simulationError
            : "FORWARD_REQUEST_EXPIRED"),
        ...failedPosition,
      });
      return;
    }
    return "open";
  }

  /** 送金レコードのステータスに応じて送金処理を次の段階に進める関数 */
  async function route(row: Transfer) {
    // 送信済み (submitted) の場合、オンチェーンで実行結果を確認
    if (row.status === "submitted") {
      if (
        row.txHash &&
        (await sequencer.finality?.(bytesToHex(row.txHash)))?.excluded
      ) {
        await store.update(row, { status: "failed", errorCode: "EXCLUDED" });
        return;
      }
      // ブロックチェーンに最新状態を確認し DB に反映
      await resolveInclusion(row);
      return;
    }
    // トラベルルール承認待ちの場合、最新状態を取得し承認済みなら次のステップへ
    if (row.status === "tr_pending") {
      await travelRule.advance(row);
      const current = await store.get(row.customerId, row.id);
      if (current.status === "tr_approved") await route(current);
      return;
    }
    // ここ以下は row.status は以下のいずれか
    // - created: 送金依頼を受け付けた状態
    // - tr_approved: トラベルルールへの承認が完了した状態
    let requested = row.forwardRequest;
    let initial = row.firstReceiptSeq;
    let fresh = false;
    // 既存の署名がなかったら署名を作成
    // (復帰処理のため署名済みのリクエストもハンドリングできるようにしてある)
    if (!requested || initial === null) {
      const signer = await store.signer(row.customerId);
      const counterparty = getAddress(bytesToHex(row.counterpartyAddress));
      let vaspId = row.counterpartyVaspId;
      if (row.status === "created") {
        // KYC レジストリを確認して問題ないかを確認
        const { payerEligible, recipient, needsTravelRule } =
          await chain.parties(signer.address, counterparty);
        if (!payerEligible || !recipient.eligible) {
          await store.update(row, {
            status: "failed",
            errorCode: payerEligible
              ? "BENEFICIARY_NOT_ELIGIBLE"
              : "ACCOUNT_NOT_ELIGIBLE",
          });
          return;
        }
        vaspId = recipient.vaspId;
        if (needsTravelRule) {
          // トラベルルール依頼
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
      if (vaspId === null) throw Error("Missing beneficiary VASP");
      const approvalExpiry =
        row.status === "tr_approved"
          ? await travelRule.approvalExpiry(row, signer.address)
          : undefined;
      if (row.status === "tr_approved" && !approvalExpiry) return;
      initial = (await sequencer.head()) + 1n;
      // 送金処理の準備
      const retained = await store.prepare(
        row,
        chain,
        signer,
        approvalExpiry,
        initial,
        vaspId,
      );
      if (!retained?.forwardRequest) return;
      requested = retained.forwardRequest;
      row = retained;
      fresh = true;
    }
    let result: Awaited<ReturnType<Sequencer["forward"]>> | undefined = !fresh
      ? await sequencer.find(requested, initial)
      : undefined;
    if (!result && !fresh && (await resolveInclusion(row)) !== "open") return;
    if (!result) {
      await checkedTip();
      result = await sequencer.forward(requested, row.id);
    }
    if (result.status === "unavailable") return;
    if (result.status === "rejected" && !result.receipt) {
      await store.update(row, { status: "failed", errorCode: result.code });
      return;
    }

    const recorded = result.status === "accepted" ? result : result.receipt;
    if (!recorded) throw new Error("Missing Sequencer Receipt");
    const submitted = await store.update(row, {
      status: "submitted",
      txHash: transferBytes(recorded.txHash),
      submittedTxHash: transferBytes(recorded.txHash),
      receiptSeq: recorded.seq,
      simulationError: result.status === "accepted" ? null : result.code,
    });
    if (submitted)
      void sequencer
        .finality(recorded.txHash, 6000)
        .then(() => route(submitted))
        .catch(() => {});
  }

  async function checkedTip() {
    const checkpoint = await store.trackedTip();
    const latest = await chain.block({ blockTag: settlement.blockTag });
    if (checkpoint) {
      const canonical =
        checkpoint.number === latest.number
          ? latest
          : checkpoint.number < latest.number
            ? await chain.block({ blockNumber: checkpoint.number })
            : undefined;
      if (canonical?.hash !== checkpoint.hash)
        throw new ServiceError(
          "SETTLEMENT_HISTORY_CONFLICT",
          "Sequencer tip conflicts with settled transfers",
          503,
        );
    }
    return { latest, checkpoint };
  }

  async function track() {
    const { latest, checkpoint } = await checkedTip();
    const base = checkpoint?.number ?? chain.startBlock - 1n;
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
      const events = await chain.events(block.hash);
      if ((await chain.block({ blockNumber: number })).hash !== block.hash)
        throw new Error("L2 changed while reading transfer events");
      await store.saveBlock(block, events);
      parent = block.hash;
    }
    await store.prune(end);
  }

  async function invalidate(customerId: string) {
    const signer = await store.signer(customerId);
    const cancel = await store.cancellation(
      customerId,
      async (id, expected) => {
        const base = await chain.snapshot(signer.address);
        if (base.prevChainHash !== expected) return;
        return chain.sign(
          signer,
          id,
          { to: zeroAddress, gas: 0n, data: "0x" },
          undefined,
          base,
        );
      },
    );
    if (!cancel) return;
    const result = await sequencer.forward(cancel.request, cancel.id);
    if (result.status === "unavailable") return;
    if (result.status === "rejected") {
      await store.finishCancellation(customerId, cancel);
      return;
    }
    const final = await sequencer.finality(result.txHash);
    if (!final) return;
    if (final.excluded || final.status === "0x0") {
      await store.finishCancellation(customerId, cancel);
      return;
    }
    const receipt = await chain.execution(
      result.txHash,
      cancel.request,
      zeroAddress,
      0n,
    );
    if (
      !receipt?.matches ||
      !receipt.executed ||
      receipt.status !== "success" ||
      !(await tracked(receipt))
    )
      return;
    const base = await chain.snapshot(signer.address);
    if (base.prevChainHash !== cancel.chainHash) return;
    await store.finishCancellation(customerId, cancel, {
      txHash: result.txHash,
      blockHash: receipt.blockHash,
    });
  }

  async function sweep(signal: AbortSignal) {
    await track();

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
    for (const customerId of await store.recoveries()) {
      signal.throwIfAborted();
      try {
        await invalidate(customerId);
      } catch {
        logService("vasp", "error", "Signed cancellation is pending", null, {
          customerId,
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
      await setTimeout(350, undefined, { signal }).catch(() => {});
    }
  }

  return {
    async create(
      id: string,
      command: {
        requestId: string;
        to: Address;
        symbol: keyof Chain["tokens"];
        amount: bigint;
        beneficiaryName?: Transfer["beneficiaryName"];
      },
    ) {
      await checkedTip();
      const row = await store.create(id, {
        ...command,
        token: chain.tokens[command.symbol],
      });
      if (row.status === "created") await route(row).catch(() => {});
      return view(await store.get(id, row.id));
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
