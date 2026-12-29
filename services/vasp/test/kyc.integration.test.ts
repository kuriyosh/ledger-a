import { fileURLToPath } from "node:url";
import { openDatabase } from "@ledgera/shared/db";
import { requestId } from "@ledgera/shared/intent";
import { eq } from "drizzle-orm";
import { type Address, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { expect, test, vi } from "vitest";
import { customerService } from "../src/customers.ts";
import { wallets } from "../src/db/schema.ts";
import { VaspStore } from "../src/db/store.ts";
import { createWalletVault } from "../src/wallet-vault.ts";
import { factory } from "./account-factory.ts";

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
  "restarts with the same signed registration, UUID and wallet after an ambiguous reply",
  async () => {
    if (!connection) throw Error("Disposable database required");
    const migrations = fileURLToPath(
      new URL("../src/db/migrations/", import.meta.url),
    );
    const a = await openDatabase(connection, "vasp_a", migrations),
      b = await openDatabase(connection, "vasp_b", migrations);
    try {
      const vault = createWalletVault(Buffer.alloc(32, 8), factory);
      const store = new VaspStore(a.db, "A", vault);
      const other = new VaspStore(
        b.db,
        "B",
        createWalletVault(Buffer.alloc(32, 9), factory),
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
        registrationIncluded: vi.fn().mockResolvedValue(false),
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
      ).resolves.toMatchObject({
        customer: { kycStatus: "registering" },
        txHash: null,
      });
      const stored = await store.customer(first.id);
      expect(stored.address).toBeTruthy();
      expect(stored.kycStatus).toBe("registering");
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
      ).toBe(chain.build.mock.calls[0][1]);
      expect(chain.build.mock.calls[0][1]).not.toBe(stored.address);
      await expect(
        new VaspStore(
          a.db,
          "A",
          createWalletVault(Buffer.alloc(32, 9), factory),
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
      const waiting = await store.createCustomer({
        ...person,
        email: "waiting@example.invalid",
      });
      intents.finality.mockResolvedValue(null);
      const registration = requestId();
      const retry = () => service.mutate(waiting.id, "register", registration);
      expect((await retry()).customer.kycStatus).toBe("registering");
      expect(intents.finality).toHaveBeenLastCalledWith(zeroHash, 0);
      chain.registrationIncluded.mockResolvedValue(true);
      expect((await retry()).customer.kycStatus).toBe("provisional");
      expect(await store.addresses()).not.toContainEqual(
        expect.objectContaining({ id: waiting.id }),
      );
      await expect(store.rejectCustomer(waiting.id)).rejects.toMatchObject({
        code: "INVALID_KYC_STATE",
      });
      await expect(
        service.mutate(waiting.id, "register", requestId()),
      ).rejects.toMatchObject({ code: "REGISTRY_OPERATION_PENDING" });
      chain.registrationIncluded.mockResolvedValueOnce(false);
      expect((await retry()).customer.kycStatus).toBe("registering");
      expect((await retry()).customer.kycStatus).toBe("provisional");
      const pending = await store.nextRegistryRequest();
      if (!pending) throw Error("Missing registration");
      const freeze = requestId();
      await expect(
        service.mutate(first.id, "suspend", freeze),
      ).rejects.toMatchObject({ code: "REGISTRY_OPERATION_PENDING" });
      const build = chain.build.getMockImplementation();
      if (!build) throw Error("Missing registry mock");
      chain.build.mockImplementationOnce(async (action, address) => {
        const { payload } = await build(action, address);
        return {
          payload: {
            ...payload,
            prevChainHash:
              `0x${"1".repeat(64)}` as typeof payload.prevChainHash,
          },
        };
      });
      await expect(
        service.mutate(first.id, "suspend", freeze),
      ).rejects.toMatchObject({ code: "REGISTRY_PENDING" });
      expect((await store.nextRegistryRequest())?.action).toBe("suspend");
      expect((await store.nextRegistryRequest(first.id))?.customerId).toBe(
        waiting.id,
      );
      await expect(
        service.mutate(first.id, "reinstate", requestId()),
      ).rejects.toMatchObject({ code: "REGISTRY_OPERATION_PENDING" });

      intents.finality.mockResolvedValue({
        status: "0x1",
        blockNumber: "0xf",
        blockHash: zeroHash,
      });
      const controller = new AbortController();
      const polling = service.poll(controller.signal);
      try {
        await vi.waitFor(
          async () => {
            expect((await store.customer(waiting.id)).kycStatus).toBe(
              "approved",
            );
          },
          { timeout: 3000 },
        );
      } finally {
        controller.abort();
        await polling;
      }
      await store.updateRegistration(pending, false);
      expect((await store.customer(waiting.id)).kycStatus).toBe("approved");
      expect(await store.nextRegistryRequest()).toBeUndefined();
    } finally {
      await a.close();
      await b.close();
    }
  },
);
