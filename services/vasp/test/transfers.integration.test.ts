import { fileURLToPath } from "node:url";
import { openDatabase } from "@ledgera/shared/db";
import { type Address, type Hex, toHex, zeroHash } from "viem";
import { expect, test } from "vitest";
import { AlertStore } from "../src/db/alerts.ts";
import { VaspStore } from "../src/db/store.ts";
import { TransferStore, transferBytes } from "../src/db/transfers.ts";
import { TravelRuleStore } from "../src/db/travel-rules.ts";
import { proofOf, transferRef } from "../src/travel-rule-model.ts";
import { createWalletVault } from "../src/wallet-vault.ts";
import { factory } from "./account-factory.ts";

const url = process.env.TEST_VASP_TRANSFERS_DATABASE_URL;
const sender: Address = "0x2222222222222222222222222222222222222222";
const token: Address = "0x1111111111111111111111111111111111111111";
const firstHash: Hex = `0x${"a".repeat(64)}`;

test.skipIf(!url)(
  "keeps finalized transfers, alerts and wallet registrations on conflicts",
  async () => {
    if (!url)
      throw new Error("Set a disposable TEST_VASP_TRANSFERS_DATABASE_URL");
    const migrations = fileURLToPath(
      new URL("../src/db/migrations/", import.meta.url),
    );
    const database = await openDatabase(url, "vasp_a", migrations);
    try {
      const vault = createWalletVault(Buffer.alloc(32, 3), factory);
      const customers = new VaspStore(database.db, "A", vault);
      const store = new TransferStore(database.db, vault);
      const owner = await customers.createCustomer({
        familyName: "fixture",
        givenName: "fixture",
        dateOfBirth: "1980-01-01",
        country: "JP",
        addressLine: "fixture",
        email: "transfer-fixture@example.invalid",
      });
      const approval = await customers.prepareRegistry(
        owner.id,
        "register",
        365,
        async (address) => ({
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
        }),
      );
      if (!approval) throw new Error("Expected a prepared approval");
      await customers.settleRegistry(approval, {
        success: true,
        txHash: zeroHash,
        blockNumber: 4n,
        blockHash: zeroHash,
      });
      const wallet = await store.signer(owner.id);
      const command = {
        to: sender,
        token,
        amount: 12n,
      };
      const results = await Promise.allSettled([
        store.create(owner.id, command),
        store.create(owner.id, command),
      ]);
      const accepted = results.find((item) => item.status === "fulfilled");
      const rejected = results.find((item) => item.status === "rejected");
      expect(rejected?.reason).toMatchObject({ code: "OPERATION_IN_PROGRESS" });
      if (!accepted) throw new Error("Expected one transfer");
      const submitted = await store.update(accepted.value, {
        status: "submitted",
        txHash: transferBytes(zeroHash),
        receiptSeq: 3n,
      });
      if (!submitted)
        throw new Error("Expected the first update to be applied");
      expect(
        await store.update(accepted.value, { status: "failed" }),
      ).toBeUndefined();
      await store.update(submitted, {
        status: "confirmed",
        blockNumber: 10n,
        blockHash: transferBytes(firstHash),
      });

      const event = {
        from: sender,
        to: wallet.address,
        token,
        amount: 31n,
        logIndex: 1,
        txHash: zeroHash,
      };
      await store.saveBlock(
        { number: 10n, hash: firstHash, parentHash: zeroHash, timestamp: 100n },
        [event],
      );
      const prior = (await store.list(owner.id, 10)).find(
        (item) => item.direction === "in",
      );
      expect(prior?.status).toBe("confirmed");
      const [latest] = await store.history(1);
      expect(latest).toMatchObject({
        transfer: { id: prior?.id, direction: "in" },
        walletAddress: transferBytes(wallet.address),
      });
      const older = await store.history(2, latest.transfer.id);
      expect(older.map(({ transfer }) => transfer.id)).toEqual([
        accepted.value.id,
      ]);
      const messages = new TravelRuleStore(database.db);
      const name = {
        primaryIdentifier: "fixture",
        secondaryIdentifier: "fixture",
      };
      const deposits = [];
      for (const expiry of [100, 101]) {
        const refId = transferRef(
          toHex(expiry, { size: 16 }),
          sender,
          wallet.address,
          token,
          event.amount,
        );
        const message = {
          refId,
          originatorVaspId: 2,
          beneficiaryVaspId: 1,
          token,
          amount: String(event.amount),
          expiry,
          originator: {
            address: sender,
            naturalPerson: {
              name,
              dateOfBirth: "1980-01-01",
              geographicAddress: { country: "JP", addressLine: "test" },
              customerIdentification: "B-1",
            },
          },
          beneficiary: { address: wallet.address, naturalPerson: { name } },
        };
        await messages.inbox(message, true, {
          status: "approved",
          attestation: proofOf(message),
          signature: toHex(1, { size: 65 }),
        });
        deposits.push({
          ...event,
          txHash: toHex(expiry, { size: 32 }),
          logIndex: deposits.length,
          refId,
        });
      }
      await store.saveBlock(
        {
          number: 11n,
          hash: toHex(11, { size: 32 }),
          parentHash: firstHash,
          timestamp: 101n,
        },
        deposits,
      );
      const history = await store.list(owner.id, 10);
      for (const [index, deposit] of deposits.entries()) {
        const payment = history.find((item) =>
          item.txHash?.equals(transferBytes(deposit.txHash)),
        );
        expect(payment).toMatchObject({
          status: "confirmed",
          refId: index === 0 ? null : transferBytes(deposit.refId),
          counterpartyVaspId: index === 0 ? null : 2,
        });
        expect((await messages.message(deposit.refId, "in")).txHash).toEqual(
          index === 0 ? null : transferBytes(deposit.txHash),
        );
      }
      const peer = await openDatabase(url, "vasp_b", migrations);
      try {
        const peerStore = new TransferStore(peer.db, vault);
        expect(await peerStore.history(2)).toEqual([]);
      } finally {
        await peer.close();
      }

      const alerts = new AlertStore(database.db);
      const [candidate] = await alerts.candidates(undefined, 10);
      if (!candidate) throw new Error("Expected confirmed deposit to evaluate");
      await Promise.all([
        alerts.evaluated(candidate, "USDLA", ["LARGE_AMOUNT"]),
        alerts.evaluated(candidate, "USDLA", ["LARGE_AMOUNT"]),
      ]);
      const [alert] = await alerts.list(10);
      expect(await alerts.list(10)).toHaveLength(1);
      await alerts.prepare(alert.id, 1_800_000_000);
      await alerts.attach(alert.id, "p_fixture");
      await expect(
        store.saveBlock(
          { number: 4n, hash: firstHash, parentHash: zeroHash, timestamp: 94n },
          [],
        ),
      ).rejects.toThrow("conflicts with finalized wallet registration");
      expect(await customers.customer(owner.id)).toMatchObject({
        kycStatus: "approved",
      });
      expect(await store.trackedBlock(4n)).toBeUndefined();
      expect(await store.get(owner.id, accepted.value.id)).toMatchObject({
        status: "confirmed",
        receiptSeq: 3n,
      });
      expect(await alerts.alert(alert.id)).toMatchObject({
        status: "freeze_requested",
        proposalId: "p_fixture",
      });
    } finally {
      await database.close();
    }
  },
);
