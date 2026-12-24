import { randomUUID } from "node:crypto";
import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import { and, asc, desc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { bytesToHex, type Hex } from "viem";
import { claim } from "../intents.ts";
import type { QuoteWire } from "../quote-model.ts";
import {
  audit,
  canSign,
  ensureAvailable,
  orderLock,
  walletLock,
} from "./pending.ts";
import { customers, swaps } from "./schema.ts";
import { findWalletOperation, transferBytes } from "./transfers.ts";

type Database = Awaited<ReturnType<typeof openDatabase>>["db"];
export type Swap = typeof swaps.$inferSelect;
export type SwapQueue = "signed" | "local" | "remote";
type Change = Partial<
  Pick<
    Swap,
    | "status"
    | "txHash"
    | "submittedTxHash"
    | "blockNumber"
    | "blockHash"
    | "receiptSeq"
    | "firstReceiptSeq"
    | "settledIn"
    | "settledOut"
    | "forwardFirstBlock"
    | "forwardRequests"
    | "simulationError"
    | "errorCode"
  >
>;
const missing = () =>
  new ServiceError("SWAP_NOT_FOUND", "交換申請が見つかりません。", 404);
const conflict = () =>
  new ServiceError("SWAP_CONFLICT", "この申請はすでに処理されています。", 409);
const now = () => Math.floor(Date.now() / 1000);
export const quoteLifetime = 600;

export class SwapStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async quote(customerId: string, quote: QuoteWire, rate: string, hash: Hex) {
    const id = `q_${randomUUID().replaceAll("-", "")}`;
    await this.db.insert(swaps).values({
      id,
      customerId,
      quote,
      rate,
      quoteHash: transferBytes(hash),
      status: "quoted",
    });
    return id;
  }
  async list(customerId: string, limit: number) {
    return this.db
      .select()
      .from(swaps)
      .where(and(eq(swaps.customerId, customerId), isNotNull(swaps.requestId)))
      .orderBy(desc(swaps.createdAt))
      .limit(limit);
  }
  async history() {
    return this.db
      .select({
        row: swaps,
        familyName: customers.familyName,
        givenName: customers.givenName,
      })
      .from(swaps)
      .innerJoin(customers, eq(customers.id, swaps.customerId))
      .where(isNotNull(swaps.requestId))
      .orderBy(desc(swaps.createdAt))
      .limit(100);
  }
  async get(id: string, customerId?: string) {
    const [row] = await this.db
      .select()
      .from(swaps)
      .where(
        and(
          eq(swaps.id, id),
          customerId === undefined
            ? undefined
            : eq(swaps.customerId, customerId),
        ),
      );
    if (!row) throw missing();
    return row;
  }
  async submit(customerId: string, id: string, requestId: string) {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(swaps)
        .where(and(eq(swaps.id, id), eq(swaps.customerId, customerId)))
        .for("update");
      if (!row) throw missing();
      if (row.requestId === requestId) return row;
      if (row.status !== "quoted" || row.quote.expiry <= now())
        throw conflict();
      await tx.execute(walletLock(customerId));
      await ensureAvailable(tx, customerId);
      if (await findWalletOperation(tx, customerId))
        throw new ServiceError(
          "OPERATION_IN_PROGRESS",
          "送金または両替の処理中です。",
          409,
        );
      await claim(tx, requestId, customerId, "swap", id, id);
      const { beneficiaryName: _, ...order } = row.quote;
      await audit(tx, requestId, "REQUESTED", {
        order,
        orderHash: bytesToHex(row.quoteHash),
      });
      const [updated] = await tx
        .update(swaps)
        .set({
          requestId,
          status: "submitted",
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(swaps.id, id))
        .returning();
      return updated;
    });
  }
  async pending(
    queue: SwapQueue,
    ownId: number,
    after: string | undefined,
    limit: number,
  ) {
    const local = sql`(${swaps.quote}->>'beneficiaryVaspId')::bigint = ${ownId}`;
    const scope =
      queue === "signed"
        ? isNotNull(swaps.forwardRequests)
        : and(
            isNull(swaps.forwardRequests),
            queue === "local" ? local : sql`not (${local})`,
          );
    return this.db
      .select()
      .from(swaps)
      .where(
        and(
          eq(swaps.status, "submitted"),
          scope,
          after ? gt(swaps.id, after) : undefined,
        ),
      )
      .orderBy(asc(swaps.id))
      .limit(limit);
  }
  async prepare(row: Swap, sign: () => Promise<Change & { funding: object }>) {
    return this.db.transaction(async (tx) => {
      await tx.execute(orderLock);
      await tx.execute(walletLock(row.customerId));
      const [current] = await tx
        .select()
        .from(swaps)
        .where(eq(swaps.id, row.id))
        .for("update");
      if (
        !current ||
        current.revision !== row.revision ||
        current.status !== "submitted" ||
        current.forwardRequests
      )
        return;
      try {
        await ensureAvailable(tx, row.customerId);
      } catch (error) {
        if (!(error instanceof ServiceError)) throw error;
        await this.write(tx, row, { status: "failed", errorCode: error.code });
        return;
      }
      if (current.quote.expiry <= now()) {
        await this.write(tx, row, {
          status: "expired",
          errorCode: "QUOTE_EXPIRED",
        });
        return;
      }
      if (!(await canSign(tx))) return;
      const { funding, ...change } = await sign();
      return this.write(tx, row, change, { funding });
    });
  }

  async update(row: Swap, change: Change, execution?: object) {
    return this.db.transaction((tx) =>
      this.write(tx, row, change, { execution }),
    );
  }

  private async write(
    tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
    row: Swap,
    change: Change,
    evidence?: object,
  ) {
    const [updated] = await tx
      .update(swaps)
      .set({ ...change, revision: row.revision + 1, updatedAt: new Date() })
      .where(
        and(
          eq(swaps.id, row.id),
          eq(swaps.status, row.status),
          eq(swaps.revision, row.revision),
        ),
      )
      .returning();
    if (!updated) return;
    const id = updated.requestId;
    if (!id) throw Error("Missing exchange request ID");
    const stage = change.forwardRequests
      ? "SIGNED"
      : change.receiptSeq
        ? "ACCEPTED"
        : change.status === "confirmed"
          ? "CONFIRMED"
          : "FAILED";
    await audit(tx, id, stage, {
      orderHash: bytesToHex(row.quoteHash),
      requests: change.forwardRequests,
      txHash: updated.txHash && bytesToHex(updated.txHash),
      receiptSeq: updated.receiptSeq,
      blockNumber: updated.blockNumber,
      blockHash: updated.blockHash && bytesToHex(updated.blockHash),
      amountIn: updated.settledIn,
      amountOut: updated.settledOut,
      errorCode: updated.errorCode,
      ...evidence,
    });
    return updated;
  }
  async recordExpired(time: number) {
    await this.db
      .update(swaps)
      .set({ status: "expired", updatedAt: new Date() })
      .where(
        and(
          eq(swaps.status, "quoted"),
          sql`(${swaps.quote}->>'expiry')::bigint <= ${time}`,
        ),
      );
  }
}
