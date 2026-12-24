import { fileURLToPath } from "node:url";
import { openDatabase } from "@ledgera/shared/db";
import { requestId } from "@ledgera/shared/intent";
import { eq } from "drizzle-orm";
import { type Address, toHex, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { expect, test, vi } from "vitest";
import { customerService } from "../src/customers.ts";
import { canSign } from "../src/db/pending.ts";
import { wallets } from "../src/db/schema.ts";
import { VaspStore } from "../src/db/store.ts";
import { TransferStore, transferBytes } from "../src/db/transfers.ts";
import { createWalletVault } from "../src/wallet-vault.ts";

const connection = process.env.TEST_VASP_DATABASE_URL;
const person = {
  familyName: "検証",
  givenName: "花子",
  dateOfBirth: "1980-02-01",
  country: "JP",
  addressLine: "東京都千代田区",
  email: "test@example.invalid",
};

test.skipIf(!connection)(
  "persists a suspension behind another customer's accepted transfer and resumes it before any new signature",
  async () => {
    if (!connection) throw Error("Disposable database required");
    const database = await openDatabase(
      connection,
      "suspensions",
      fileURLToPath(new URL("../src/db/migrations/", import.meta.url)),
    );
    const { db } = database;
    const vault = createWalletVault(Buffer.alloc(32, 8));
    const store = new VaspStore(db, "A", vault);
    const transfers = new TransferStore(db, vault);
    const next = toHex(33, { size: 32 });
    const payload = {
      from: toHex(1, { size: 20 }),
      to: toHex(2, { size: 20 }),
      gas: "400000",
      value: "0",
      deadline: 2000000000,
      requestId: toHex(1, { size: 16 }),
      signature: zeroHash,
      prevChainHash: zeroHash,
      data: zeroHash,
    };
    const chain = {
      build: vi
        .fn()
        .mockResolvedValue({ payload: { ...payload, prevChainHash: next } }),
    };
    const intents = {
      forward: vi
        .fn()
        .mockResolvedValue({ status: "accepted", seq: 2n, txHash: next }),
      finality: vi.fn().mockResolvedValue({
        status: "0x1",
        blockNumber: "0xe",
        blockHash: zeroHash,
      }),
      status: vi.fn().mockResolvedValue({ outcome: { txHash: null } }),
    };
    try {
      const a = await store.createCustomer(person);
      const b = await store.createCustomer({
        ...person,
        email: "another@example.test",
      });
      for (const customer of [a, b]) {
        const reg = await store.prepareRegistry(
          customer.id,
          "register",
          365,
          async () => ({ payload }),
        );
        if (!reg) throw Error("Missing registration");
        await store.settleRegistry(reg, {
          success: true,
          txHash: zeroHash,
          blockNumber: 1n,
          blockHash: zeroHash,
        });
      }
      const command = { to: payload.to, token: payload.from, amount: 1n };
      const source = await transfers.create(a.id, command);
      const signer = await transfers.signer(a.id);
      const reader = {
        snapshot: vi.fn().mockResolvedValue({
          prevChainHash: zeroHash,
          hash: zeroHash,
          number: 1n,
        }),
        spendable: vi
          .fn()
          .mockResolvedValue({ balance: 10n, frozen: 0n, eligible: true }),
        plan: vi.fn().mockResolvedValue({
          firstBlock: 1n,
          chainHash: next,
          request: { ...payload, from: signer.address },
        }),
      };
      const signed = await transfers.prepare(
        source,
        reader,
        signer,
        undefined,
        1n,
      );
      if (!signed) throw Error("No debit");
      const submitted = await transfers.update(signed, {
        status: "submitted",
        txHash: transferBytes(next),
        receiptSeq: 1n,
      });
      if (!submitted) throw Error("Not submitted");
      const beforeStop = await transfers.create(b.id, command);
      const id = requestId();
      const service = customerService(store, chain, intents, 365);
      for (let i = 0; i < 2; i++)
        expect(await service.mutate(b.id, "suspend", id)).toMatchObject({
          queued: true,
          customer: { suspensionPending: true },
        });
      await expect(
        service.mutate(b.id, "suspend", requestId()),
      ).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
      const restarted = new VaspStore(db, "A", vault);
      expect(await restarted.nextSuspension()).toEqual({ id, resource: b.id });
      expect(await canSign(db, "transfer")).toBe(false);
      expect(
        await restarted.prepareRegistry(b.id, "suspend", 365, chain.build, id),
      ).toBeUndefined();
      expect(chain.build).not.toHaveBeenCalled();
      await transfers.prepare(
        beforeStop,
        reader,
        await transfers.signer(b.id),
        undefined,
        2n,
      );
      expect((await transfers.get(b.id, beforeStop.id)).errorCode).toBe(
        "ACCOUNT_SUSPENDED",
      );
      expect(reader.plan).toHaveBeenCalledTimes(1);
      await expect(transfers.create(b.id, command)).rejects.toMatchObject({
        code: "ACCOUNT_SUSPENDED",
      });
      await transfers.update(submitted, { status: "confirmed" });
      expect(await canSign(db, "transfer")).toBe(false);
      const controller = new AbortController();
      const resumed = customerService(restarted, chain, intents, 365);
      const worker = resumed.poll(controller.signal);
      try {
        await vi.waitFor(async () =>
          expect(await restarted.customer(b.id)).toMatchObject({
            suspensionPending: false,
            suspended: true,
          }),
        );
      } finally {
        controller.abort();
        await worker;
      }
      expect(chain.build).toHaveBeenCalledTimes(1);
      expect(intents.forward).toHaveBeenCalledWith(
        expect.objectContaining({ prevChainHash: next }),
        id,
      );
      expect(await canSign(db, "transfer")).toBe(true);
      expect(await resumed.mutate(b.id, "suspend", id)).toMatchObject({
        queued: false,
        txHash: next,
      });
      await expect(transfers.create(b.id, command)).rejects.toMatchObject({
        code: "ACCOUNT_SUSPENDED",
      });
      await resumed.mutate(b.id, "reinstate", requestId());
      expect((await restarted.customer(b.id)).suspended).toBe(false);
      const rejected = requestId();
      await resumed.mutate(b.id, "suspend", rejected);
      const pending = await restarted.prepareRegistry(
        b.id,
        "suspend",
        365,
        chain.build,
        rejected,
      );
      if (!pending) throw Error("Missing suspension");
      await restarted.settleRegistry(pending, {
        success: false,
        blockNumber: 2n,
        blockHash: zeroHash,
      });
      await expect(transfers.create(b.id, command)).rejects.toMatchObject({
        code: "ACCOUNT_SUSPENDED",
      });
      chain.build.mockResolvedValueOnce(undefined);
      await resumed.mutate(b.id, "reinstate", requestId());
      expect((await transfers.create(b.id, command)).status).toBe("created");
    } finally {
      await database.close();
    }
  },
);

test.skipIf(!connection)(
  "restarts with the same signed registration, UUID and wallet after an ambiguous reply",
  async () => {
    if (!connection) throw Error("Disposable database required");
    const migrations = fileURLToPath(
      new URL("../src/db/migrations/", import.meta.url),
    );
    const a = await openDatabase(connection, "vasp_a", migrations),
      b = await openDatabase(connection, "vasp_b", migrations);
    try {
      const vault = createWalletVault(Buffer.alloc(32, 8));
      const store = new VaspStore(a.db, "A", vault);
      const other = new VaspStore(
        b.db,
        "B",
        createWalletVault(Buffer.alloc(32, 9)),
      );
      const first = await store.createCustomer(person);
      const second = await other.createCustomer(person);
      expect(first.id).toMatch(/^A-/);
      expect(second.id).toMatch(/^B-/);
      await expect(store.createCustomer(person)).rejects.toMatchObject({
        code: "CUSTOMER_EXISTS",
      });
      const login = await store.startSession(person.email);
      expect(await store.sessionCustomer(login.token)).toBe(first.id);
      expect(await other.sessionCustomer(login.token)).toBeUndefined();
      expect(
        await store.sessionCustomer(login.token, login.expiresAt),
      ).toBeUndefined();
      const id = requestId();
      const chain = {
        build: vi.fn(async (_action: string, address: Address) => ({
          payload: {
            to: address,
            from: address,
            gas: "400000",
            value: "0",
            deadline: 1800000000,
            requestId: "0x00000000000000000000000000000001" as const,
            prevChainHash:
              "0x0000000000000000000000000000000000000000000000000000000000000000" as const,
            signature: zeroHash,
            data: zeroHash,
          },
        })),
      };
      const intents = {
        forward: vi
          .fn()
          .mockResolvedValueOnce({ status: "unavailable" })
          .mockResolvedValue({ status: "accepted", seq: 3n, txHash: zeroHash }),
        finality: vi.fn().mockResolvedValue({
          status: "0x1",
          blockNumber: "0xe",
          blockHash: zeroHash,
        }),
        status: vi.fn().mockResolvedValue({ outcome: { txHash: zeroHash } }),
      };
      await expect(
        customerService(store, chain, intents, 365).mutate(
          first.id,
          "register",
          id,
        ),
      ).rejects.toMatchObject({ code: "REGISTRY_PENDING" });
      const stored = await store.customer(first.id);
      expect(stored.address).toBeTruthy();
      expect(stored.kycStatus).toBe("pending");
      const restarted = new VaspStore(a.db, "A", vault);
      const service = customerService(restarted, chain, intents, 365);
      const updated = await service.mutate(first.id, "register", id);
      expect(updated.customer.kycStatus).toBe("approved");
      expect(updated.customer.address).toBe(stored.address);
      expect(updated.txHash).toBe(zeroHash);
      expect(intents.forward.mock.calls[0]).toEqual(
        intents.forward.mock.calls[1],
      );
      expect(chain.build).toHaveBeenCalledTimes(1);
      await service.mutate(first.id, "register", id);
      expect(intents.forward).toHaveBeenCalledTimes(2);
      await expect(
        service.mutate(first.id, "suspend", id),
      ).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
      const [wallet] = await a.db
        .select()
        .from(wallets)
        .where(eq(wallets.customerId, first.id));
      expect(wallet.registeredBlockNumber).toBe(14n);
      if (!stored.address) throw Error("Missing address");
      expect(
        privateKeyToAccount(
          vault.recover(first.id, stored.address, wallet.encryptedPrivateKey),
        ).address,
      ).toBe(stored.address);
      await expect(
        new VaspStore(
          a.db,
          "A",
          createWalletVault(Buffer.alloc(32, 9)),
        ).verifyWalletKey(),
      ).rejects.toThrow();
      await restarted.verifyWalletKey();
      const rejected = await store.createCustomer({
        ...person,
        email: "failed@example.invalid",
      });
      intents.forward.mockResolvedValueOnce({
        status: "rejected",
        code: "ACCOUNT_FROZEN",
      });
      const failedId = requestId();
      await expect(
        service.mutate(rejected.id, "register", failedId),
      ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
      expect(await store.nextRegistryRequest()).toBeUndefined();
      expect((await store.customer(rejected.id)).kycStatus).toBe("error");
    } finally {
      await a.close();
      await b.close();
    }
  },
);
