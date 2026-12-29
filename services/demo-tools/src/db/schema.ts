import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  customType,
  numeric,
  pgSchema,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";

const demo = pgSchema("demo");
const height = (name: string) => bigint(name, { mode: "bigint" });
const bytes = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

export const mintRequests = demo.table(
  "mint_requests",
  {
    id: text("id").primaryKey(),
    token: text("token", { enum: ["JPYLA", "USDLA"] }),
    recipient: bytes("recipient").notNull(),
    amount: numeric("amount", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    sender: bytes("sender"),
    nonce: height("nonce").notNull(),
    firstBlock: height("first_block").notNull(),
    txHash: bytes("tx_hash").notNull().unique(),
    rawTx: bytes("raw_tx").notNull(),
    status: text("status", {
      enum: ["pending", "submitted", "confirmed", "failed"],
    })
      .notNull()
      .default("pending"),
    blockHash: bytes("block_hash"),
  },
  (row) => [
    uniqueIndex("mint_one_pending")
      .on(row.status)
      .where(sql`${row.status} = 'pending'`),
    check("mint_positive_amount", sql`${row.amount} > 0`),
  ],
);
