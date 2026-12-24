import { randomUUID } from "node:crypto";
import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { Hex } from "viem";
import { claim } from "../intents.ts";
import type { QuoteWire } from "../quote-model.ts";
import { ensureAvailable, walletLock } from "./pending.ts";
import { customers, swapSettings, swaps } from "./schema.ts";
import { findWalletOperation, transferBytes } from "./transfers.ts";

type Database = Awaited<ReturnType<typeof openDatabase>>["db"];
export type Swap = typeof swaps.$inferSelect;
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
    | "makerSignature"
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
export const approvalWindow = 600;

export class SwapStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async initialize(rate: string) {
    await this.db
      .insert(swapSettings)
      .values({ id: 1, rate, enabled: true })
      .onConflictDoNothing();
  }
  async settings() {
    const [settings] = await this.db.select().from(swapSettings);
    return settings;
  }
  async configure(input: { rate: string; enabled: boolean }) {
    const [settings] = await this.db
      .update(swapSettings)
      .set(input)
      .where(eq(swapSettings.id, 1))
      .returning();
    return settings;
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
      .orderBy(desc(sql`${swaps.status} = 'pending'`), desc(swaps.createdAt))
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
      .orderBy(desc(sql`${swaps.status} = 'pending'`), desc(swaps.createdAt))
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
  async submit(
    customerId: string,
    id: string,
    requestId: string,
    hash: (quote: QuoteWire) => Hex,
  ) {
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
      const [settings] = await tx.select().from(swapSettings).for("share");
      if (!settings.enabled || settings.rate !== row.rate)
        throw new ServiceError(
          "QUOTE_CHANGED",
          "交換条件が変更されました。見積もりを取り直してください。",
          409,
        );
      await claim(tx, requestId, customerId, "swap", id, id);
      const quote = { ...row.quote, expiry: now() + approvalWindow };
      const [updated] = await tx
        .update(swaps)
        .set({
          requestId,
          quote,
          quoteHash: transferBytes(hash(quote)),
          status: "pending",
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(swaps.id, id))
        .returning();
      return updated;
    });
  }
  async decide(
    row: Swap,
    decision:
      | { status: "cancelled" | "rejected" }
      | { status: "failed"; errorCode: string }
      | { status: "submitted" },
  ) {
    return this.db.transaction(async (tx) => {
      if (decision.status === "submitted") {
        await tx.execute(walletLock(row.customerId));
        await ensureAvailable(tx, row.customerId);
        if (await findWalletOperation(tx, row.customerId))
          throw new ServiceError(
            "OPERATION_IN_PROGRESS",
            "この顧客の取引を処理しています。",
            409,
          );
      }
      const [updated] = await tx
        .update(swaps)
        .set({
          status: decision.status,
          errorCode: decision.status === "failed" ? decision.errorCode : null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(swaps.id, row.id),
            eq(swaps.status, "pending"),
            sql`(${swaps.quote}->>'expiry')::bigint > extract(epoch from clock_timestamp())`,
          ),
        )
        .returning();
      if (!updated) throw conflict();
      return updated;
    });
  }
  async pending() {
    // All customers share the same treasury signing key. Wait for finality before signing the next swap.
    return this.db
      .select()
      .from(swaps)
      .where(eq(swaps.status, "submitted"))
      .orderBy(
        desc(isNotNull(swaps.forwardRequests)),
        asc(swaps.updatedAt),
        asc(swaps.id),
      )
      .limit(1);
  }
  async update(row: Swap, change: Change) {
    const [updated] = await this.db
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
    return updated as Swap | undefined;
  }
  async recordExpired(time: number) {
    await this.db
      .update(swaps)
      .set({ status: "expired", updatedAt: new Date() })
      .where(
        and(
          sql`${swaps.status} in ('quoted','pending')`,
          sql`(${swaps.quote}->>'expiry')::bigint <= ${time}`,
        ),
      );
  }
}
