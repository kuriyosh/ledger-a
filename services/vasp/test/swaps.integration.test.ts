import { fileURLToPath } from "node:url";
import { openDatabase } from "@ledgera/shared/db";
import { requestId } from "@ledgera/shared/intent";
import { eq, sql } from "drizzle-orm";
import { type Hex, toHex, zeroAddress } from "viem";
import { expect, test } from "vitest";
import { customers, swaps } from "../src/db/schema.ts";
import { SwapStore } from "../src/db/swaps.ts";

const url = process.env.TEST_VASP_TRANSFERS_DATABASE_URL;
test.skipIf(!url)(
  "a wallet cannot submit competing orders; expiry and retries retain the signed terms",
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
          recipient: zeroAddress,
          vaspId: 1,
          beneficiaryVaspId: 1,
          exactOutput: false,
          taker: zeroAddress,
          makerToken: zeroAddress,
          takerToken: zeroAddress,
          makerAmount: "1",
          takerAmount: "150",
          nonce,
          expiry: Math.floor(Date.now() / 1000) + 60,
        };
        const id = await store.quote(customerId, quote, "150", nonce);
        return store.get(id);
      }
      const expired = await submit();
      await db.db
        .update(swaps)
        .set({ quote: { ...expired.quote, expiry: 1 } })
        .where(eq(swaps.id, expired.id));
      await expect(
        store.submit(customerId, expired.id, requestId()),
      ).rejects.toMatchObject({ status: 409 });
      await store.recordExpired(Math.floor(Date.now() / 1000));
      expect((await store.get(expired.id)).status).toBe("expired");
      const a = await submit(),
        b = await submit();
      const decisions = await Promise.allSettled(
        [a, b].map((row) => store.submit(customerId, row.id, requestId())),
      );
      const success = decisions.filter((d) => d.status === "fulfilled");
      expect(success).toHaveLength(1);
      const row = success[0].value;
      await db.db.execute(
        sql`insert into wallets(customer_id,address,encrypted_private_key,suspended,valid_until) values(${customerId},decode(repeat('01',20),'hex'),decode('00','hex'),true,now()+interval '1 day')`,
      );
      await store.prepare(row, async () => {
        throw Error("Must not sign while suspended");
      });
      expect((await store.get(row.id)).errorCode).toBe("ACCOUNT_SUSPENDED");
      expect(row.status).toBe("submitted");
      expect(
        (await store.submit(customerId, row.id, row.requestId ?? "")).quote,
      ).toEqual(row.quote);
      expect(
        decisions.find((d) => d.status === "rejected")?.reason,
      ).toMatchObject({ status: 409 });
    } finally {
      await db.close();
    }
  },
);
