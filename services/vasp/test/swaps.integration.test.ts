import { fileURLToPath } from "node:url";
import { openDatabase } from "@ledgera/shared/db";
import { requestId } from "@ledgera/shared/intent";
import { eq } from "drizzle-orm";
import { type Hex, toHex, zeroAddress } from "viem";
import { expect, test } from "vitest";
import { customers, swaps } from "../src/db/schema.ts";
import { SwapStore } from "../src/db/swaps.ts";

const url = process.env.TEST_VASP_TRANSFERS_DATABASE_URL;
test.skipIf(!url)(
  "only one decision wins; expired requests cannot settle",
  async () => {
    if (!url)
      throw new Error("Set a disposable TEST_VASP_TRANSFERS_DATABASE_URL");
    const db = await openDatabase(
      url,
      "swap_test",
      fileURLToPath(new URL("../src/db/migrations/", import.meta.url)),
    );
    try {
      const store = new SwapStore(db.db);
      await store.initialize("150");
      const customerId = requestId();
      await db.db.insert(customers).values({
        id: customerId,
        email: `${customerId}@example.test`,
        familyName: "Test",
        givenName: "Test",
        dateOfBirth: "1980-01-01",
        country: "JP",
        addressLine: "Test",
      });
      async function submit() {
        const nonce: Hex = toHex(crypto.getRandomValues(new Uint8Array(32)));
        const quote = {
          maker: zeroAddress,
          taker: zeroAddress,
          makerToken: zeroAddress,
          takerToken: zeroAddress,
          makerAmount: "1",
          takerAmount: "150",
          nonce,
          expiry: Math.floor(Date.now() / 1000) + 60,
        };
        const id = await store.quote(customerId, quote, "150", nonce);
        return store.submit(customerId, id, requestId(), () => nonce);
      }
      const expired = await submit();
      await db.db
        .update(swaps)
        .set({ quote: { ...expired.quote, expiry: 1 } })
        .where(eq(swaps.id, expired.id));
      await expect(
        store.decide(expired, { status: "submitted" }),
      ).rejects.toMatchObject({ status: 409 });
      await store.recordExpired(Math.floor(Date.now() / 1000));
      expect((await store.get(expired.id)).status).toBe("expired");
      const row = await submit();
      const decisions = await Promise.allSettled([
        store.decide(row, { status: "submitted" }),
        store.decide(row, { status: "cancelled" }),
        store.decide(row, { status: "rejected" }),
      ]);
      const success = decisions.filter((d) => d.status === "fulfilled");
      expect(success).toHaveLength(1);
      for (const decision of decisions)
        if (decision.status === "rejected")
          expect(decision.reason).toMatchObject({ status: 409 });
      expect((await store.get(row.id)).status).toBe(success[0].value.status);
    } finally {
      await db.close();
    }
  },
);
