import { fileURLToPath } from "node:url";
import type { Deployment } from "@ledgera/config";
import { openDatabase } from "@ledgera/shared/db";
import { rawSequencer } from "@ledgera/shared/sequencer";
import { numberToHex, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { expect, test, vi } from "vitest";
import { mintRequests } from "../src/db/schema.ts";
import { mintChain, mintService } from "../src/mint.ts";

const url = process.env.TEST_DEMO_DATABASE_URL;
test.skipIf(!url)(
  "mint stays provisional across a reorg and records only the final outcome",
  async () => {
    if (!url) throw Error("Disposable DB required");
    const db = await openDatabase(
      url,
      "demo",
      fileURLToPath(new URL("../src/db/migrations/", import.meta.url)),
    );
    try {
      const rpc = "http://127.0.0.1:1";
      const issuer = privateKeyToAccount(numberToHex(1, { size: 32 }));
      const chain = mintChain({ chainId: 31337 } as Deployment, rpc, issuer);
      const service = mintService(db, chain, rawSequencer(rpc));
      const receipt = vi.spyOn(chain, "receipt");
      const block = numberToHex(123, { size: 32 });
      const observe = (
        finalized: boolean,
        status: "success" | "reverted",
        blockHash = block,
      ) =>
        receipt.mockResolvedValueOnce({
          finalized,
          status,
          blockHash,
        } as NonNullable<Awaited<ReturnType<typeof chain.receipt>>>);
      const input = {
        token: "USDLA",
        to: issuer.address,
        amount: 50n,
      } as const;
      observe(false, "success");
      const out = await service.submit("test", input, async () => ({
        sender: Buffer.alloc(20),
        nonce: 0n,
        firstBlock: 1n,
        txHash: Buffer.alloc(32),
        rawTx: Buffer.from([2]),
      }));
      expect(out).toEqual({ txHash: zeroHash, status: "submitted" });
      const row = async () => (await db.db.select().from(mintRequests))[0];
      receipt.mockResolvedValueOnce(undefined);
      await service.reconcile();
      expect(await row()).toMatchObject({
        status: "submitted",
        blockHash: null,
      });
      observe(false, "reverted", zeroHash);
      await service.reconcile();
      expect((await row()).status).toBe("submitted");
      observe(true, "reverted", zeroHash);
      await service.reconcile();
      expect(await row()).toMatchObject({
        status: "failed",
        blockHash: Buffer.alloc(32),
      });
    } finally {
      await db.close();
    }
  },
);
