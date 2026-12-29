import { fileURLToPath } from "node:url";
import type { Deployment } from "@ledgera/config";
import { openDatabase } from "@ledgera/shared/db";
import { hashForwardRequest } from "@ledgera/shared/forward-request";
import { requestId } from "@ledgera/shared/intent";
import { sql } from "drizzle-orm";
import { type Address, type Hex, toHex, zeroAddress, zeroHash } from "viem";
import { expect, test, vi } from "vitest";
import { VaspStore } from "../src/db/store.ts";
import { TransferStore, transferBytes } from "../src/db/transfers.ts";
import { transferChain } from "../src/transfer-chain.ts";
import { createWalletVault } from "../src/wallet-vault.ts";
import { factory } from "./account-factory.ts";

const url = process.env.TEST_VASP_TRANSFERS_DATABASE_URL;
const address = (n: number) => toHex(n, { size: 20 });
const token = address(1),
  other = address(2),
  to = address(3),
  forwarder = address(4);

test.skipIf(!url)(
  "reserves finalized funds per currency, recovers a failed suffix and never signs a retry twice",
  async () => {
    if (!url) throw Error("Missing test database");
    const database = await openDatabase(
      url,
      "pending_test",
      fileURLToPath(new URL("../src/db/migrations/", import.meta.url)),
    );
    try {
      const vault = createWalletVault(Buffer.alloc(32, 7), factory);
      const customers = new VaspStore(database.db, "A", vault);
      const owner = await customers.createCustomer({
        familyName: "A",
        givenName: "B",
        dateOfBirth: "1980-01-01",
        country: "JP",
        addressLine: "test",
        email: "continuous@example.invalid",
      });
      let store = new TransferStore(database.db, vault);
      const chainId = 31337;
      const domain = { chainId, verifyingContract: forwarder };
      let finalized: Hex = zeroHash;
      let recipientVasp = 1;
      const client = {
        getBlock: async () => ({ hash: zeroHash, number: 5n }),
        readContract: async ({
          functionName,
          args,
        }: {
          functionName: string;
          args: Address[];
        }) => {
          switch (functionName) {
            case "balanceOf":
              return 50000n;
            case "getFrozenTokens":
              return 5000n;
            case "getAccount":
              return { vaspId: args[0] === to ? recipientVasp : 1, kind: 1 };
            case "isHolder":
              return true;
            case "chainHashes":
              return finalized;
            default:
              throw Error(functionName);
          }
        },
      } as unknown as Parameters<typeof transferChain>[0];
      const chain = transferChain(
        client,
        {
          auditStartBlock: 1,
          chainId,
          contracts: {
            ledgerForwarder: forwarder,
            JPYLA: token,
            USDLA: other,
            kycRegistry: address(5),
            blocklist: address(6),
          },
        } as Deployment,
        1,
      );
      const register = await customers.prepareRegistry(
        owner.id,
        "register",
        365,
        async (from) => ({
          payload: {
            from,
            to: address(5),
            gas: "400000",
            value: "0",
            requestId: toHex(1, { size: 16 }),
            deadline: 1800000000,
            data: zeroHash,
            prevChainHash: zeroHash,
            signature: zeroHash,
          },
        }),
      );
      if (!register) throw Error("registration");
      await customers.settleRegistry(register, {
        success: true,
        txHash: zeroHash,
        blockHash: zeroHash,
        blockNumber: 2n,
      });
      const signer = await store.signer(owner.id);
      const command = (amount: bigint, currency: Address = token) => ({
        amount,
        token: currency,
        to,
        requestId: requestId(),
      });
      const plan = vi.spyOn(chain, "plan");
      async function submit(
        amount: bigint,
        seq: bigint,
        currency: Address = token,
      ) {
        const input = command(amount, currency);
        const row = await store.create(owner.id, input);
        const [a, b] = await Promise.all([
          store.prepare(row, chain, signer, undefined, seq, 1),
          store.prepare(row, chain, signer, undefined, seq, 1),
        ]);
        const signed = a ?? b;
        if (!signed?.forwardRequest) throw Error("No signature");
        const call = signed.forwardRequest;
        const next = hashForwardRequest(domain, {
          ...call,
          value: 0n,
          gas: BigInt(call.gas),
        });
        const submitted = await store.update(signed, {
          status: "submitted",
          txHash: transferBytes(toHex(seq, { size: 32 })),
          receiptSeq: seq,
        });
        if (!submitted) throw Error("Not submitted");
        expect((await store.create(owner.id, input)).forwardRequest).toEqual(
          call,
        );
        return { submitted, next, call };
      }
      const reserved = async () =>
        (
          await database.db.execute(
            sql`select amount::text from reserved_balances order by token`,
          )
        ).rows;
      const pending = await store.create(owner.id, command(10n));
      const approved = await store.update(pending, {
        status: "tr_approved",
        counterpartyVaspId: 2,
      });
      if (!approved) throw Error("Expected an approved transfer");
      recipientVasp = 3;
      await store.prepare(
        approved,
        chain,
        signer,
        Math.floor(Date.now() / 1000) + 60,
        40n,
        2,
      );
      expect(await store.get(owner.id, approved.id)).toMatchObject({
        status: "failed",
        errorCode: "ACCOUNT_NOT_ELIGIBLE",
        forwardRequest: null,
      });
      expect(plan).not.toHaveBeenCalled();
      expect(await reserved()).toEqual([]);
      recipientVasp = 1;
      const first = await submit(10000n, 41n);
      store = new TransferStore(database.db, vault);
      const second = await submit(20000n, 42n);
      expect(second.call.prevChainHash).toBe(first.next);
      expect(await reserved()).toEqual([{ amount: "30000" }]);
      const summary = await customers.walletSummary(owner.id, signer.address, {
        reader: chain,
        balances: async (_address, hash) => {
          expect(hash).toBe(zeroHash);
          return { JPYLA: "50000", USDLA: "50000", mockUsdc: "0" };
        },
      });
      expect(summary.funds.JPYLA).toEqual({
        reserved: "30000",
        frozen: "5000",
        available: "15000",
      });
      expect(summary.funds.USDLA?.available).toBe("45000");
      const excess = await store.create(owner.id, command(15001n));
      await store.prepare(excess, chain, signer, undefined, 43n, 1);
      expect((await store.get(owner.id, excess.id)).errorCode).toBe(
        "INSUFFICIENT_AVAILABLE_BALANCE",
      );
      const third = await submit(30000n, 43n, other);
      expect(third.call.prevChainHash).toBe(second.next);
      expect(plan).toHaveBeenCalledTimes(3);
      expect(await reserved()).toEqual([
        { amount: "30000" },
        { amount: "30000" },
      ]);
      await expect(
        store.update(second.submitted, { status: "confirmed" }),
      ).rejects.toThrow("Predecessor");
      await store.update(first.submitted, { status: "confirmed" });
      finalized = first.next;
      await store.update(second.submitted, {
        status: "failed",
        errorCode: "REVERTED",
      });
      await expect(store.create(owner.id, command(1n))).rejects.toMatchObject({
        code: "OPERATION_IN_PROGRESS",
      });
      expect(await store.recoveries()).toEqual([]);
      await store.update(third.submitted, {
        status: "failed",
        errorCode: "REVERTED",
      });
      expect(await store.recoveries()).toEqual([owner.id]);
      const sign = vi.fn((id: string) =>
        chain.sign(signer, id, { to: zeroAddress, data: "0x", gas: 0n }),
      );
      const cancel = await store.cancellation(owner.id, sign);
      if (!cancel) throw Error("Missing cancellation");
      expect(cancel.request.prevChainHash).toBe(first.next);
      expect(await store.cancellation(owner.id, sign)).toEqual(cancel);
      expect(sign).toHaveBeenCalledTimes(1);
      expect(await reserved()).toEqual([
        { amount: "20000" },
        { amount: "30000" },
      ]);
      await store.finishCancellation(owner.id, cancel, {
        txHash: zeroHash,
        blockHash: zeroHash,
      });
      finalized = cancel.chainHash;
      expect(await reserved()).toEqual([]);
      expect((await submit(10n, 45n)).call.prevChainHash).toBe(
        cancel.chainHash,
      );
      expect(
        (
          await database.db.execute(
            sql`select * from transfer_audit where stage='CANCELLED'`,
          )
        ).rows,
      ).toHaveLength(2);
      await expect(
        database.db.execute(sql`delete from transfer_audit`),
      ).rejects.toThrow();
    } finally {
      await database.close();
    }
  },
);
