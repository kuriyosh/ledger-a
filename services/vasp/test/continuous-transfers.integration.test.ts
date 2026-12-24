import { fileURLToPath } from "node:url";
import type { Deployment } from "@ledgera/config";
import { openDatabase } from "@ledgera/shared/db";
import { hashForwardRequest } from "@ledgera/shared/forward-request";
import { requestId } from "@ledgera/shared/intent";
import { sql } from "drizzle-orm";
import { type Address, type Hex, toHex, zeroAddress, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { expect, test, vi } from "vitest";
import { canSign, exclusiveOrder } from "../src/db/pending.ts";
import { VaspStore } from "../src/db/store.ts";
import { TransferStore, transferBytes } from "../src/db/transfers.ts";
import { intentStore } from "../src/intents.ts";
import { transferChain } from "../src/transfer-chain.ts";
import { createWalletVault } from "../src/wallet-vault.ts";

const url = process.env.TEST_VASP_TRANSFERS_DATABASE_URL;
const migrations = fileURLToPath(
  new URL("../src/db/migrations/", import.meta.url),
);
const address = (n: number) => toHex(n, { size: 20 });
const token = address(1),
  other = address(2),
  to = address(3),
  forwarder = address(4);

test.skipIf(!url)(
  "keeps the VASP predecessor reserved across a lost treasury response and a worker restart",
  async () => {
    if (!url) throw Error("Missing test database");
    const database = await openDatabase(url, "exclusive_test", migrations);
    const { db } = database;
    const signer = privateKeyToAccount(toHex(22, { size: 32 }));
    const network = {
      chainId: 31337,
      receiptSigner: zeroAddress,
      relay: {
        forwarder,
        salt: zeroHash,
        tokens: [token],
        registry: address(5),
        exchangeRegistry: address(6),
        exchangeExecutor: address(7),
        mockUsdc: address(8),
        gateway: address(9),
        signers: { 1: signer.address },
      },
    };
    const open = () =>
      intentStore(
        db,
        network,
        1,
        signer,
        "http://gateway.invalid",
        "key",
        "http://sequencer.invalid",
      );
    const id = requestId();
    const build = vi.fn(async () => ({
      from: signer.address,
      to: token,
      prevChainHash: zeroHash,
      value: "0" as const,
      gas: "200000",
      deadline: 2000000000,
      requestId: toHex(1, { size: 16 }),
      data: "0x00" as Hex,
      signature: "0x01" as Hex,
    }));
    const submit = (request: string) =>
      exclusiveOrder(
        db,
        open(),
        request,
        "demo",
        "treasury:deposit",
        {},
        build,
      );
    const offline = vi.fn().mockRejectedValue(Error("offline"));
    vi.stubGlobal("fetch", offline);
    const controller = new AbortController();
    try {
      expect((await submit(id)).status).toBe("unavailable");
      expect(await canSign(db, "transfer")).toBe(false);
      await expect(submit(requestId())).rejects.toMatchObject({
        code: "OPERATION_IN_PROGRESS",
      });
      expect((await submit(id)).status).toBe("unavailable");
      expect(build).toHaveBeenCalledTimes(1);
      const result = {
        kind: "accepted",
        seq: "1",
        proof: { txHash: zeroHash },
      };
      await db.execute(
        sql`insert into intent_results(id,result,ack) values(${id},${JSON.stringify(result)},'{}')`,
      );
      offline.mockImplementation(async () => Response.json({ result: null }));
      expect((await submit(id)).status).toBe("unavailable");
      expect(await canSign(db, "transfer")).toBe(false);
      offline.mockImplementation(async () =>
        Response.json({ result: { status: "0x1" } }),
      );
      const worker = open().poll(controller.signal);
      try {
        await vi.waitFor(async () =>
          expect(await canSign(db, "transfer")).toBe(true),
        );
      } finally {
        controller.abort();
        await worker;
      }
      expect(build).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      await database.close();
    }
  },
);

test.skipIf(!url)(
  "reserves finalized funds per currency, recovers a failed suffix and never signs a retry twice",
  async () => {
    if (!url) throw Error("Missing test database");
    const database = await openDatabase(url, "pending_test", migrations);
    try {
      const vault = createWalletVault(Buffer.alloc(32, 7));
      const customers = new VaspStore(database.db, "A", vault);
      const create = (email: string) =>
        customers.createCustomer({
          familyName: "A",
          givenName: "B",
          dateOfBirth: "1980-01-01",
          country: "JP",
          addressLine: "test",
          email,
        });
      const owner = await create("continuous@example.invalid");
      const otherOwner = await create("another@example.invalid");
      let store = new TransferStore(database.db, vault);
      const chainId = 31337;
      const domain = { chainId, verifyingContract: forwarder };
      let finalized: Hex = zeroHash;
      const client = {
        getBlock: async () => ({ hash: zeroHash, number: 5n }),
        readContract: async ({ functionName }: { functionName: string }) => {
          switch (functionName) {
            case "balanceOf":
              return 50000n;
            case "getFrozenTokens":
              return 5000n;
            case "isHolder":
              return true;
            case "chainHashes":
              return finalized;
            default:
              throw Error(functionName);
          }
        },
      } as unknown as Parameters<typeof transferChain>[0];
      const chain = transferChain(client, {
        auditStartBlock: 1,
        chainId,
        contracts: {
          ledgerForwarder: forwarder,
          tJPY: token,
          tUSD: other,
          kycRegistry: address(5),
        },
      } as Deployment);
      for (const customer of [owner, otherOwner]) {
        const register = await customers.prepareRegistry(
          customer.id,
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
      }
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
        customer = owner,
      ) {
        const signer = await store.signer(customer.id);
        const input = command(amount, currency);
        const row = await store.create(customer.id, input);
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
        expect((await store.create(customer.id, input)).forwardRequest).toEqual(
          call,
        );
        return { submitted, next, call };
      }
      const reserved = async () =>
        (
          await database.db.execute(
            sql`select amount::text from reserved_balances order by token, customer_id`,
          )
        ).rows;
      const first = await submit(10000n, 41n);
      store = new TransferStore(database.db, vault);
      const second = await submit(20000n, 42n);
      expect(second.call.prevChainHash).toBe(first.next);
      expect(await reserved()).toEqual([{ amount: "30000" }]);
      const excess = await store.create(owner.id, command(15001n));
      await store.prepare(excess, chain, signer, undefined, 43n);
      expect((await store.get(owner.id, excess.id)).errorCode).toBe(
        "INSUFFICIENT_AVAILABLE_BALANCE",
      );
      const third = await submit(30000n, 43n, token, otherOwner);
      expect(third.call.from).not.toBe(second.call.from);
      expect(third.call.prevChainHash).toBe(second.next);
      const fourth = await submit(40000n, 44n, other);
      expect(fourth.call.prevChainHash).toBe(third.next);
      expect(plan).toHaveBeenCalledTimes(4);
      expect(await reserved()).toEqual([
        { amount: "30000" },
        { amount: "30000" },
        { amount: "40000" },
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
      await expect(
        store.create(otherOwner.id, command(1n)),
      ).rejects.toMatchObject({ code: "OPERATION_IN_PROGRESS" });
      expect(await store.recoveries()).toEqual([]);
      await store.update(third.submitted, {
        status: "failed",
        errorCode: "REVERTED",
      });
      expect(await store.recoveries()).toEqual([]);
      await store.update(fourth.submitted, {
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
        { amount: "40000" },
      ]);
      await store.finishCancellation(owner.id, cancel, {
        txHash: zeroHash,
        blockHash: zeroHash,
      });
      finalized = cancel.chainHash;
      expect(await reserved()).toEqual([]);
      expect(
        (await submit(10n, 45n, token, otherOwner)).call.prevChainHash,
      ).toBe(cancel.chainHash);
      expect(
        (
          await database.db.execute(
            sql`select * from transfer_audit where stage='CANCELLED'`,
          )
        ).rows,
      ).toHaveLength(3);
      await expect(
        database.db.execute(sql`delete from transfer_audit`),
      ).rejects.toThrow();
    } finally {
      await database.close();
    }
  },
);
