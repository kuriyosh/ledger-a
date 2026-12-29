import { randomUUID } from "node:crypto";
import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import { requestId } from "@ledgera/shared/intent";
import { and, asc, desc, eq, gt, inArray, lt, ne, sql } from "drizzle-orm";
import { type Address, bytesToHex, getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { claim } from "../intents.ts";
import type { transferChain } from "../transfer-chain.ts";
import type { createWalletVault } from "../wallet-vault.ts";
import {
  audit,
  cancellation,
  type ExecutionEvidence,
  ensureAvailable,
  finishCancellation,
  recoveries,
  reservation,
  reserve,
  settle,
  walletLock,
} from "./pending.ts";
import {
  customers,
  processedBlocks,
  swaps,
  transfers,
  travelRuleMessages,
  wallets,
} from "./schema.ts";

type Database = Awaited<ReturnType<typeof openDatabase>>["db"];
type Vault = ReturnType<typeof createWalletVault>;

export type Transfer = typeof transfers.$inferSelect;
export type ForwardPayload = NonNullable<Transfer["forwardRequest"]>;
export type TransferCommand = {
  requestId?: string;
  to: Address;
  token: Address;
  amount: bigint;
  beneficiaryName?: Transfer["beneficiaryName"];
};
type TransferChange = Partial<
  Pick<
    typeof transfers.$inferInsert,
    | "status"
    | "counterpartyVaspId"
    | "refId"
    | "txHash"
    | "blockNumber"
    | "blockHash"
    | "logIndex"
    | "receiptSeq"
    | "forwardRequest"
    | "forwardFirstBlock"
    | "submittedTxHash"
    | "firstReceiptSeq"
    | "simulationError"
    | "errorCode"
  >
>;
export type IncomingTransfer = {
  from: Address;
  to: Address;
  token: Address;
  amount: bigint;
  txHash: Hex;
  logIndex: number;
  refId?: Hex;
};
export type TransferBlock = {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
  timestamp: bigint;
};

export const transferBytes = (value: Hex) => Buffer.from(value.slice(2), "hex");
const transferId = () => `tr_${randomUUID().replaceAll("-", "")}`;
const active = ["created", "tr_pending", "tr_approved", "submitted"] as const;
type Chain = ReturnType<typeof transferChain>;
export async function findWalletOperation(
  db: Pick<Database, "select">,
  customerId: string,
  allowSubmitted = false,
) {
  const [transfer] = await db
    .select({ id: transfers.id })
    .from(transfers)
    .where(
      and(
        eq(transfers.customerId, customerId),
        eq(transfers.direction, "out"),
        inArray(
          transfers.status,
          allowSubmitted ? ["created", "tr_pending", "tr_approved"] : active,
        ),
      ),
    )
    .limit(1);
  if (transfer) return transfer;
  const [swap] = await db
    .select({ id: swaps.id })
    .from(swaps)
    .where(and(eq(swaps.customerId, customerId), eq(swaps.status, "submitted")))
    .limit(1);
  return swap;
}

export const outgoingRequestId = (transferId: string) => transferId.slice(3);

export function transferJson(row: Transfer, tokenSymbol: string) {
  return {
    id: row.id,
    requestId: row.direction === "out" ? outgoingRequestId(row.id) : null,
    direction: row.direction,
    counterpartyAddress: getAddress(bytesToHex(row.counterpartyAddress)),
    counterpartyVaspId: row.counterpartyVaspId,
    token: tokenSymbol,
    amount: row.amount.toString(),
    status: row.status,
    refId: row.refId && bytesToHex(row.refId),
    txHash: row.txHash && bytesToHex(row.txHash),
    blockNumber: row.blockNumber?.toString() ?? null,
    blockHash: row.blockHash && bytesToHex(row.blockHash),
    logIndex: row.logIndex,
    receiptSeq: row.receiptSeq?.toString() ?? null,
    submittedTxHash: row.submittedTxHash && bytesToHex(row.submittedTxHash),
    errorCode: row.errorCode,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class TransferStore {
  private readonly db: Database;
  private readonly vault: Vault;

  constructor(db: Database, vault: Vault) {
    this.db = db;
    this.vault = vault;
  }

  async create(customerId: string, command: TransferCommand) {
    return this.db.transaction(async (tx) => {
      await tx.execute(walletLock(customerId));
      const id = command.requestId ?? requestId();
      const resource = `tr_${id}`;
      const prior = await claim(tx, id, customerId, "transfer", resource, [
        command.token,
        command.to,
        command.amount,
        command.beneficiaryName,
      ]);
      if (prior) {
        const [row] = await tx
          .select()
          .from(transfers)
          .where(eq(transfers.id, prior.resource));
        return row;
      }
      const [customer] = await tx
        .select({ status: customers.kycStatus })
        .from(customers)
        .innerJoin(wallets, eq(wallets.customerId, customers.id))
        .where(eq(customers.id, customerId));
      if (customer?.status !== "approved") {
        throw new ServiceError(
          "KYC_REQUIRED",
          "An approved customer wallet is required",
          403,
        );
      }
      await ensureAvailable(tx, customerId);
      const pending = await findWalletOperation(tx, customerId, true);
      if (pending) {
        throw new ServiceError(
          "OPERATION_IN_PROGRESS",
          "A wallet operation is in progress",
          409,
          { id: pending.id },
        );
      }
      const [created] = await tx
        .insert(transfers)
        .values({
          id: resource,
          customerId,
          direction: "out",
          status: "created",
          counterpartyAddress: transferBytes(command.to),
          token: transferBytes(command.token),
          amount: command.amount,
          beneficiaryName: command.beneficiaryName,
        })
        .returning();
      await audit(tx, id, "REQUESTED", {
        token: command.token,
        to: command.to,
        amount: command.amount,
      });
      return created;
    });
  }

  async list(customerId: string, limit: number) {
    return this.db
      .select()
      .from(transfers)
      .where(eq(transfers.customerId, customerId))
      .orderBy(desc(transfers.createdAt), desc(transfers.id))
      .limit(limit);
  }

  async history(limit: number, before?: string) {
    const boundary = before
      ? this.db
          .select({ createdAt: transfers.createdAt, id: transfers.id })
          .from(transfers)
          .where(eq(transfers.id, before))
      : undefined;
    return this.db
      .select({ transfer: transfers, walletAddress: wallets.address })
      .from(transfers)
      .leftJoin(wallets, eq(wallets.customerId, transfers.customerId))
      .where(
        boundary
          ? sql`(${transfers.createdAt}, ${transfers.id}) < (${boundary})`
          : undefined,
      )
      .orderBy(desc(transfers.createdAt), desc(transfers.id))
      .limit(limit);
  }

  async get(customerId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(transfers)
      .where(and(eq(transfers.id, id), eq(transfers.customerId, customerId)));
    if (!row)
      throw new ServiceError("TRANSFER_NOT_FOUND", "Transfer not found", 404);
    return row;
  }

  async signer(customerId: string) {
    const [wallet] = await this.db
      .select()
      .from(wallets)
      .where(eq(wallets.customerId, customerId));
    if (!wallet) throw new Error("Customer wallet is missing");
    const address = getAddress(bytesToHex(wallet.address));
    const key = privateKeyToAccount(
      this.vault.recover(customerId, address, wallet.encryptedPrivateKey),
    );
    return { address, signTypedData: key.signTypedData };
  }

  async pending(after: string | undefined, limit: number) {
    return this.db
      .select()
      .from(transfers)
      .where(
        and(
          eq(transfers.direction, "out"),
          inArray(transfers.status, [
            "created",
            "tr_pending",
            "tr_approved",
            "submitted",
          ]),
          after === undefined ? undefined : gt(transfers.id, after),
        ),
      )
      .orderBy(asc(transfers.id))
      .limit(limit);
  }

  // 送金準備の Tx 処理
  async prepare(
    row: Transfer,
    chain: Pick<Chain, "snapshot" | "spendable" | "parties" | "plan">,
    signer: Awaited<ReturnType<TransferStore["signer"]>>,
    approvalExpiry: number | undefined,
    firstReceiptSeq: bigint,
    vaspId: number,
  ) {
    return this.db.transaction(async (tx) => {
      await tx.execute(walletLock(row.customerId));
      // 重複チェック
      const [current] = await tx
        .select()
        .from(transfers)
        .where(eq(transfers.id, row.id));
      if (
        !current ||
        current.revision !== row.revision ||
        current.forwardRequest ||
        current.status !== row.status
      )
        return;
      // アカウントが停止中ではないかをチェック
      try {
        await ensureAvailable(tx, row.customerId);
      } catch (error) {
        if (!(error instanceof ServiceError)) throw error;
        await this.write(tx, row, { status: "failed", errorCode: error.code });
        return;
      }
      // 見込みハッシュを取得
      const base = await chain.snapshot(signer.address);
      const state = await reservation(tx, row, base.prevChainHash);
      if (!state) return;
      const token = getAddress(bytesToHex(row.token));
      const to = getAddress(bytesToHex(row.counterpartyAddress));
      const [funds, parties] = await Promise.all([
        chain.spendable(signer.address, token, base.hash),
        chain.parties(signer.address, to, base.hash),
      ]);
      if (
        !parties.payerEligible ||
        !parties.recipient.eligible ||
        parties.recipient.vaspId !== vaspId ||
        parties.needsTravelRule !== (approvalExpiry !== undefined)
      ) {
        await this.write(tx, row, {
          status: "failed",
          errorCode: "ACCOUNT_NOT_ELIGIBLE",
        });
        return;
      }
      if (
        approvalExpiry !== undefined &&
        approvalExpiry <= Math.floor(Date.now() / 1000)
      ) {
        await this.write(tx, row, { status: "tr_expired" });
        return;
      }
      if (funds.balance - funds.frozen - state.reserved < row.amount) {
        await this.write(tx, row, {
          status: "failed",
          errorCode: "INSUFFICIENT_AVAILABLE_BALANCE",
        });
        return;
      }
      const plan = await chain.plan(
        signer,
        outgoingRequestId(row.id),
        token,
        to,
        row.amount,
        approvalExpiry,
        { ...base, prevChainHash: state.prevChainHash },
      );
      const retained = await this.write(tx, row, {
        forwardRequest: plan.request,
        firstReceiptSeq,
        forwardFirstBlock: plan.firstBlock,
        counterpartyVaspId: vaspId,
      });
      if (retained)
        await reserve(tx, row, base.prevChainHash, plan, {
          ...funds,
          reserved: state.reserved,
        });
      return retained;
    });
  }

  recoveries() {
    return recoveries(this.db);
  }
  cancellation(customerId: string, sign: Parameters<typeof cancellation>[2]) {
    return cancellation(this.db, customerId, sign);
  }
  finishCancellation(
    customerId: string,
    cancel: Parameters<typeof finishCancellation>[2],
    proof?: Parameters<typeof finishCancellation>[3],
  ) {
    return finishCancellation(this.db, customerId, cancel, proof);
  }

  async update(
    row: Transfer,
    change: TransferChange,
    execution?: ExecutionEvidence,
  ) {
    return this.db.transaction(async (tx) => {
      await tx.execute(walletLock(row.customerId));
      return this.write(tx, row, change, execution);
    });
  }

  private async write(
    tx: Pick<Database, "update" | "execute">,
    row: Transfer,
    change: TransferChange,
    execution?: ExecutionEvidence,
  ) {
    const [updated] = await tx
      .update(transfers)
      .set({ ...change, updatedAt: new Date(), revision: row.revision + 1 })
      .where(
        and(
          eq(transfers.id, row.id),
          eq(transfers.status, row.status),
          eq(transfers.revision, row.revision),
        ),
      )
      .returning();
    if (updated && change.status && updated.direction === "out") {
      if (updated.forwardRequest) await settle(tx, updated, execution);
      else if (change.status === "failed")
        await audit(tx, outgoingRequestId(row.id), "FAILED", {
          error: change.errorCode,
        });
    }
    return updated as Transfer | undefined;
  }

  async trackedTip() {
    const rows = await this.db
      .select()
      .from(processedBlocks)
      .orderBy(desc(processedBlocks.number))
      .limit(1);
    const row = rows.at(0);
    return row && { number: row.number, hash: bytesToHex(row.hash) };
  }

  async trackedBlock(number: bigint) {
    const [row] = await this.db
      .select()
      .from(processedBlocks)
      .where(eq(processedBlocks.number, number));
    return row ? { number: row.number, hash: bytesToHex(row.hash) } : undefined;
  }

  async saveBlock(block: TransferBlock, events: IncomingTransfer[]) {
    await this.db.transaction(async (tx) => {
      await tx
        .insert(processedBlocks)
        .values({ number: block.number, hash: transferBytes(block.hash) });
      const [conflict] = await tx
        .select({ id: wallets.customerId })
        .from(wallets)
        .where(
          and(
            eq(wallets.registeredBlockNumber, block.number),
            ne(wallets.registeredBlockHash, transferBytes(block.hash)),
          ),
        )
        .limit(1);
      if (conflict)
        throw new Error("Block conflicts with finalized wallet registration");
      if (!events.length) return;
      const addresses = [
        ...new Set(events.map((event) => event.to.toLowerCase() as Address)),
      ];
      const registered = await tx
        .select({ id: wallets.customerId, address: wallets.address })
        .from(wallets)
        .where(inArray(wallets.address, addresses.map(transferBytes)));
      const byAddress = new Map(
        registered.map(({ address, id }) => [bytesToHex(address), id]),
      );
      const refs = events.flatMap((event) =>
        event.refId ? [transferBytes(event.refId)] : [],
      );
      const messages =
        refs.length === 0
          ? []
          : await tx
              .select({
                refId: travelRuleMessages.refId,
                vaspId: travelRuleMessages.counterpartyVaspId,
              })
              .from(travelRuleMessages)
              .where(
                and(
                  eq(travelRuleMessages.direction, "in"),
                  eq(travelRuleMessages.status, "approved"),
                  inArray(travelRuleMessages.refId, refs),
                  sql`(${travelRuleMessages.payload}->>'expiry')::bigint >= ${block.timestamp}`,
                ),
              );
      const peers = new Map(
        messages.map(({ refId, vaspId }) => [bytesToHex(refId), vaspId]),
      );
      const rows = events.flatMap((event) => {
        const id = byAddress.get(event.to.toLowerCase() as Address);
        if (!id) return [];
        return [
          {
            id: transferId(),
            customerId: id,
            direction: "in" as const,
            counterpartyAddress: transferBytes(event.from),
            counterpartyVaspId: event.refId
              ? peers.get(event.refId)
              : undefined,
            token: transferBytes(event.token),
            amount: event.amount,
            status: "confirmed" as const,
            txHash: transferBytes(event.txHash),
            blockNumber: block.number,
            blockHash: transferBytes(block.hash),
            logIndex: event.logIndex,
            refId:
              event.refId && peers.has(event.refId)
                ? transferBytes(event.refId)
                : undefined,
          },
        ];
      });
      if (rows.length) await tx.insert(transfers).values(rows);
      for (const row of rows) {
        if (!row.refId) continue;
        await tx
          .update(travelRuleMessages)
          .set({ txHash: row.txHash })
          .where(
            and(
              eq(travelRuleMessages.refId, row.refId),
              eq(travelRuleMessages.direction, "in"),
              eq(travelRuleMessages.status, "approved"),
            ),
          );
      }
    });
  }

  async prune(finalized: bigint) {
    await this.db
      .delete(processedBlocks)
      .where(lt(processedBlocks.number, finalized));
  }
}
