import { fileURLToPath } from "node:url";
import { openDatabase } from "@ledgera/shared/db";
import { requestId } from "@ledgera/shared/intent";
import { sql } from "drizzle-orm";
import { numberToHex, zeroAddress, zeroHash } from "viem";
import { expect, test } from "vitest";
import { reserve } from "../src/budget.ts";

const url = process.env.TEST_GATEWAY_DATABASE_URL;
test.skipIf(!url)(
  "reprices the same intent without bypassing either daily cap",
  async () => {
    if (!url) throw Error("Disposable DB required");
    const db = await openDatabase(
      url,
      "gateway",
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    );
    try {
      const a = {
        intentHash: zeroHash,
        intent: { vaspId: 1, requestId: requestId() },
      };
      const b = {
        intentHash: numberToHex(1, { size: 32 }),
        intent: { vaspId: 1, requestId: requestId() },
      };
      const budget = { DAILY_COUNT: 2, DAILY_WEI: 100n };
      const check = (body: typeof b, amount: bigint) =>
        reserve(db.db, budget, zeroAddress, body, amount);
      expect(await check(a, 10n)).toBe(true);
      expect(await check(b, 40n)).toBe(true);
      expect(await check(a, 60n)).toBe(true);
      expect(await check(a, 61n)).toBe(false);
      expect(await check(b, 41n)).toBe(false);
      expect(
        await check(
          {
            ...b,
            intentHash: numberToHex(2, { size: 32 }),
            intent: { vaspId: 1, requestId: requestId() },
          },
          0n,
        ),
      ).toBe(false);
      await db.db.execute(
        sql`update relays set cost=1 where hash=${a.intentHash}`,
      );
      expect(await check(a, 1n)).toBe(false);
      expect(await check(b, 99n)).toBe(true);
    } finally {
      await db.close();
    }
  },
);
