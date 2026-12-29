import { fileURLToPath } from "node:url";
import { blocklistAbi, kycRegistryAbi, ledgerTokenAbi } from "@ledgera/abis";
import { openDatabase } from "@ledgera/shared/db";
import {
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  type Hex,
  zeroAddress,
  zeroHash,
} from "viem";
import { expect, test } from "vitest";
import {
  balancesHistory,
  chainStatus,
  tokenTransfers,
} from "../src/db/schema.ts";
import { IndexerStore } from "../src/db/store.ts";
import { decoder } from "../src/decode.ts";
import { chainQuery } from "../src/query.ts";
import { registryQuery } from "../src/registry-query.ts";
import type { ChainBlock } from "../src/rpc.ts";
import { chainState } from "../src/state.ts";

const databaseUrl = process.env.TEST_INDEXER_DATABASE_URL;
const firstHash = `0x${"a".repeat(64)}` as Hex;
const secondHash = `0x${"b".repeat(64)}` as Hex;

const address = (index: number) =>
  `0x${index.toString(10).padStart(40, "0")}` as Address;
const contracts = {
  kycRegistry: address(1),
  blocklist: address(3),
  ledgerForwarder: address(2),
  JPYLA: address(4),
  USDLA: address(5),
  exchangeExecutor: address(6),
  exchangeRegistry: address(21),
  currencyRegistry: address(22),
  mockUsdc: address(23),
  consortiumSafe: address(9),
};
const sender = address(11);
const beneficiary = address(12);
type ChainLog = ChainBlock["transactions"][number]["receipt"]["logs"][number];

function event(
  abi: "token" | "registry",
  name:
    | "Transfer"
    | "EnforcementEnabled"
    | "VaspEndpointChanged"
    | "AccountUpdated",
  topicArgs: Record<string, Address | number>,
  data: Hex,
) {
  const topics = encodeEventTopics({
    abi: abi === "token" ? ledgerTokenAbi : kycRegistryAbi,
    eventName: name,
    args: topicArgs,
  }).filter((value) => typeof value === "string");
  return {
    address: abi === "token" ? contracts.USDLA : contracts.kycRegistry,
    topics,
    data,
  };
}

function block(
  number: bigint,
  hash: Hex,
  parentHash: Hex,
  items: Pick<ChainLog, "address" | "topics" | "data">[],
): ChainBlock {
  const txHash = `0x${(number + 1n).toString(16).padStart(64, "0")}` as Hex;
  const position = {
    blockNumber: number,
    blockHash: hash,
    transactionIndex: 0,
  };
  return {
    number,
    hash,
    parentHash,
    timestamp: number + 1n,
    transactions: [
      {
        hash: txHash,
        ...position,
        type: 2,
        from: sender,
        to: contracts.USDLA,
        value: 0n,
        nonce: number,
        gas: 100_000n,
        input: "0x",
        receipt: {
          ...position,
          transactionHash: txHash,
          gasUsed: 21_000n,
          status: 1,
          logs: items.map((item, logIndex) => ({
            ...item,
            ...position,
            transactionHash: txHash,
            logIndex,
          })),
        },
      },
    ],
  };
}

test.skipIf(!databaseUrl)(
  "backfills stored events and balances without replacing finalized history",
  async () => {
    if (!databaseUrl)
      throw new Error("Set TEST_INDEXER_DATABASE_URL to a disposable database");
    const database = await openDatabase(
      databaseUrl,
      "indexer",
      fileURLToPath(new URL("../src/db/migrations/", import.meta.url)),
    );
    try {
      const store = new IndexerStore(database.db, 0n);
      await store.initialize();
      await expect(
        store.append(
          undefined,
          block(0n, firstHash, zeroHash, [
            event(
              "registry",
              "AccountUpdated",
              { account: sender, vaspId: 1, actor: beneficiary },
              encodeAbiParameters(
                [
                  { type: "uint8" },
                  { type: "uint8" },
                  { type: "uint64" },
                  { type: "uint64" },
                  { type: "bytes32" },
                ],
                [1, 1, 0n, 7n, zeroHash],
              ),
            ),
            {
              ...event(
                "token",
                "Transfer",
                { from: zeroAddress, to: sender },
                encodeAbiParameters([{ type: "uint256" }], [10n]),
              ),
            },
          ]),
        ),
      ).resolves.toBe(true);
      const first = await store.tip();
      await expect(
        store.append(
          first,
          block(1n, secondHash, firstHash, [
            {
              address: contracts.blocklist,
              topics: encodeEventTopics({
                abi: blocklistAbi,
                eventName: "BlocklistUpdated",
                args: { account: sender, actor: beneficiary },
              }).filter((value) => typeof value === "string"),
              data: encodeAbiParameters(
                [{ type: "bool" }, { type: "bytes32" }],
                [true, zeroHash],
              ),
            },
            event(
              "token",
              "Transfer",
              { from: sender, to: beneficiary },
              encodeAbiParameters([{ type: "uint256" }], [4n]),
            ),
            event(
              "registry",
              "EnforcementEnabled",
              { actor: sender },
              encodeAbiParameters([{ type: "uint64" }], [8n]),
            ),
            event(
              "registry",
              "VaspEndpointChanged",
              { vaspId: 1 },
              encodeAbiParameters([{ type: "string" }], ["http://vasp-a"]),
            ),
          ]),
        ),
      ).resolves.toBe(true);
      const derived = new IndexerStore(database.db, 0n, {
        decode: decoder(contracts),
        tokens: contracts,
        state: {
          balance: async () => 10n,
          registry: async () => ({
            registryVersion: 0n,
            enforcementEnabled: false,
          }),
        },
      });
      await expect(derived.backfill()).resolves.toBe(true);
      await expect(derived.backfill()).resolves.toBe(true);
      const initial = (await database.db.select().from(chainStatus))[0];
      expect(initial).toMatchObject({
        derivedBlock: 1n,
        enforcementEnabled: true,
        registryVersion: 9n,
      });
      expect(
        (await database.db.select().from(balancesHistory))
          .map((row) => row.balance)
          .sort(),
      ).toEqual([10n, 4n, 6n]);
      const changes = await database.db.select().from(tokenTransfers);
      expect(changes.find((row) => row.blockNumber === 1n)?.amount).toBe(4n);

      const url = "http://unused.invalid";
      const registry = registryQuery(
        database.db,
        { contracts, vasps: { a: 1, b: 2, network: 0 } },
        url,
        chainState(url, contracts),
      );
      expect((await registry.account(sender, 0n)).account).toMatchObject({
        status: 1,
        blocked: false,
        version: "7",
      });
      expect((await registry.account(sender)).account).toMatchObject({
        status: 1,
        blocked: true,
        version: "7",
      });
      expect((await registry.accounts({ limit: 10 })).accounts).toMatchObject([
        { address: sender, status: 1, blocked: true, registeredFromBlock: "0" },
      ]);

      const query = chainQuery(database.db, decoder(contracts), async () => []);
      const recent = await query.transactions({
        limit: 1,
      });
      expect(recent.transactions).toMatchObject([{ blockNumber: "1" }]);
      expect(recent.nextBefore).toBe("1:0");
      expect(
        (await query.transactions({ limit: 10, block: 0n, address: sender }))
          .transactions,
      ).toMatchObject([{ blockNumber: "0" }]);

      const last = await store.tip();
      if (!last) throw new Error("Expected an indexed block");
      expect(initial?.finalizedBlock).toBeNull();
      expect(
        await store.updateFinality(
          { unsafe: 1n, safe: last, finalized: last },
          last,
        ),
      ).toBe(true);
      expect((await query.status()).finalizedBlock).toBe("1");
      await expect(store.rewind(last, 0n)).rejects.toThrow("finalized block");
      await expect(
        store.append(last, block(2n, zeroHash, firstHash, [])),
      ).rejects.toThrow("does not continue");
      expect(await store.tip()).toEqual(last);
    } finally {
      await database.close();
    }
  },
);
