import { fileURLToPath } from "node:url";
import { openDatabase } from "@ledgera/shared/db";
import { requestId } from "@ledgera/shared/intent";
import { eq, sql } from "drizzle-orm";
import { type Hex, toHex, zeroAddress } from "viem";
import { expect, test, vi } from "vitest";
import { customers, swaps } from "../src/db/schema.ts";
import { SwapStore } from "../src/db/swaps.ts";
import { swapService } from "../src/swaps.ts";

const url = process.env.TEST_VASP_TRANSFERS_DATABASE_URL;
test.skipIf(!url)(
  "waiting exchange approvals neither hide local orders nor starve later peers",
  async () => {
    if (!url) throw new Error("Disposable database required");
    const db = await openDatabase(
      url,
      "swap_queue",
      fileURLToPath(new URL("../src/db/migrations/", import.meta.url)),
    );
    try {
      const store = new SwapStore(db.db);
      const expiry = Math.floor(Date.now() / 1000) + 600;
      const ids = Array.from({ length: 102 }, (_, i) =>
        String(i + 1).padStart(3, "0"),
      );
      await db.db.insert(customers).values(
        ids.map((id) => ({
          id,
          email: `${id}@example.test`,
          familyName: "Test",
          givenName: "Test",
          dateOfBirth: "1980-01-01",
          country: "JP",
          addressLine: "Test",
        })),
      );
      await db.db.insert(swaps).values(
        ids.map((id) => {
          const local = id === "101";
          const nonce = toHex(Number(id), { size: 32 });
          const taker = toHex(Number(id), { size: 20 });
          return {
            id: `q_${id}`,
            customerId: id,
            quoteHash: Buffer.from(nonce.slice(2), "hex"),
            quote: {
              maker: zeroAddress,
              recipient: local ? taker : zeroAddress,
              vaspId: 1,
              beneficiaryVaspId: local ? 1 : 2,
              exactOutput: false,
              taker,
              makerToken: zeroAddress,
              takerToken: zeroAddress,
              makerAmount: "1",
              takerAmount: "150",
              nonce,
              expiry,
            },
            rate: "150",
            status: "quoted" as const,
          };
        }),
      );
      for (const id of ids) await store.submit(id, `q_${id}`, requestId());
      const plan = vi.fn().mockResolvedValue({
        firstBlock: 1n,
        requests: [{ from: zeroAddress }],
      });
      const approval = vi.fn().mockResolvedValue(undefined);
      const forward = vi.fn().mockResolvedValue({
        status: "accepted",
        txHash: toHex(1, { size: 32 }),
        seq: 1n,
      });
      const finality = vi.fn().mockResolvedValue({ excluded: "EXCLUDED" });
      const worker = swapService(
        store,
        { signer: vi.fn() },
        {
          funding: vi.fn().mockResolvedValue({
            eligible: true,
            blocked: false,
            frozen: 0n,
            balance: 500n,
          }),
          plan,
          chainHash: vi.fn(),
          finalizedRequest: vi.fn(),
          receipt: vi.fn(),
        },
        {
          head: vi.fn().mockResolvedValue(0n),
          find: vi.fn(),
          forward,
          finality,
        },
        { exchangeApprovalExpiry: approval },
        1,
      );
      const sweep = () =>
        worker.sweep(async () => true, new AbortController().signal);
      await sweep();
      expect(plan).toHaveBeenCalledTimes(1);
      expect(forward).toHaveBeenCalledWith(expect.any(Array), "q_101");
      await sweep();
      expect(finality).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 12; i++) await sweep();
      expect(new Set(approval.mock.calls.map(([row]) => row.id)).size).toBe(
        101,
      );
      expect(plan).toHaveBeenCalledTimes(1);
    } finally {
      await db.close();
    }
  },
);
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
