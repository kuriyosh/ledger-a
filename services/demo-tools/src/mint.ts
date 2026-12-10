import { ledgerTokenAbi } from "@ledgera/abis";
import { type Deployment, defineLedgerChain } from "@ledgera/config";
import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import { finalizedReplacement } from "@ledgera/shared/finalized-nonce";
import type { rawGateway } from "@ledgera/shared/raw-gateway";
import { eq } from "drizzle-orm";
import {
  type Address,
  bytesToHex,
  createPublicClient,
  encodeFunctionData,
  getAddress,
  type Hex,
  http,
  isAddress,
  keccak256,
  type LocalAccount,
  TransactionReceiptNotFoundError,
  zeroAddress,
} from "viem";
import { z } from "zod";
import { mintRequests } from "./db/schema.ts";

type Database = Awaited<ReturnType<typeof openDatabase>>;
type Mint = typeof mintRequests.$inferSelect;
const toBytes = (value: Hex) => Buffer.from(value.slice(2), "hex");

export const tokenRecipient = z
  .string()
  .refine((value) => isAddress(value), { abort: true })
  .transform((value) => getAddress(value))
  .refine((value) => value !== zeroAddress);
export const tokenAmount = z
  .string()
  .regex(/^[1-9]\d{0,77}$/)
  .transform(BigInt)
  .pipe(z.bigint().max((1n << 256n) - 1n));
export const mintInput = z.strictObject({
  token: z.enum(["tJPY", "tUSD"]),
  to: tokenRecipient,
  amount: tokenAmount,
});
export type MintInput = z.output<typeof mintInput>;
type OperationInput = MintInput | { token: null; amount: null; to: Address };

export function mintChain(
  deployment: Deployment,
  rpc: string,
  issuer: LocalAccount,
) {
  const client = createPublicClient({
    chain: defineLedgerChain(deployment.environment, {
      rpcUrl: rpc,
      devnetChainId: deployment.chainId,
    }),
    transport: http(rpc, { retryCount: 0, timeout: 5_000 }),
  });

  return {
    client,
    latest: () => client.getBlockNumber({ cacheTime: 0 }),
    async verify() {
      if ((await client.getChainId()) !== deployment.chainId)
        throw new Error("Demo chain ID differs from the deployment");
      for (const token of ["tJPY", "tUSD"] as const)
        if (
          !(await client.readContract({
            address: deployment.contracts[token],
            abi: ledgerTokenAbi,
            functionName: "isAgent",
            args: [issuer.address],
          }))
        )
          throw new Error("Demo issuer key must be a token agent");
    },
    mint(input: MintInput) {
      return this.build(
        deployment.contracts[input.token],
        encodeFunctionData({
          abi: ledgerTokenAbi,
          functionName: "mint",
          args: [input.to, input.amount],
        }),
      );
    },
    async build(to: Address, data: Hex, sender = issuer) {
      const [head, nonce, estimatedGas] = await Promise.all([
        client.getBlock(),
        client.getTransactionCount({
          address: sender.address,
          blockTag: "pending",
        }),
        client.estimateGas({ account: sender.address, to, data }),
      ]);
      const minimum = 2n * (head.baseFeePerGas ?? 0n) + 1n;
      const cap = 100_000_000_000n;
      const rawTx = await sender.signTransaction({
        chainId: deployment.chainId,
        type: "eip1559",
        to,
        data,
        nonce,
        gas: (13n * estimatedGas + 9n) / 10n,
        maxFeePerGas: minimum > cap ? minimum : cap,
        maxPriorityFeePerGas: 1n,
      });
      return {
        sender: toBytes(sender.address),
        rawTx: toBytes(rawTx),
        txHash: toBytes(keccak256(rawTx)),
        nonce: BigInt(nonce),
        firstBlock: head.number,
      };
    },
    async receipt(hash: Hex) {
      try {
        const result = await client.getTransactionReceipt({ hash });
        if (
          (await client.getBlock({ blockNumber: result.blockNumber })).hash ===
          result.blockHash
        )
          return result;
      } catch (error) {
        if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
      }
    },
    async wait(hash: Hex) {
      await client.waitForTransactionReceipt({
        hash,
        checkReplacement: false,
        timeout: 18_000,
        pollingInterval: 500,
      });
      return this.receipt(hash);
    },
    async replaced(request: Mint) {
      const sender = request.sender
        ? bytesToHex(request.sender)
        : issuer.address;
      return finalizedReplacement(
        {
          finalized: () =>
            client.getBlock({
              blockTag: "finalized",
              includeTransactions: true,
            }),
          body: (blockHash) =>
            client.getBlock({ blockHash, includeTransactions: true }),
          async hashAt(blockNumber) {
            return (await client.getBlock({ blockNumber })).hash;
          },
          countAt: (blockHash) =>
            client.getTransactionCount({
              address: sender,
              blockHash,
              requireCanonical: true,
            }),
        },
        {
          sender,
          nonce: Number(request.nonce),
          txHash: bytesToHex(request.txHash),
          firstBlock: request.firstBlock,
        },
      );
    },
  };
}

export async function exclusive<T>(
  database: Database,
  lock: string,
  act: () => Promise<T>,
) {
  let result: { value: T } | undefined;
  await database.exclusive(lock, async () => {
    result = { value: await act() };
  });
  if (!result)
    throw new ServiceError(
      "DEMO_OPERATION_IN_PROGRESS",
      "Demo operation in progress",
      409,
    );
  return result.value;
}

export function mintService(
  database: Database,
  chain: ReturnType<typeof mintChain>,
  gateway: ReturnType<typeof rawGateway>,
) {
  async function settle(request: Mint) {
    const txHash = bytesToHex(request.txHash);
    const pending = () =>
      new ServiceError("MINT_PENDING", "取引結果を確認しています。", 503, {
        txHash,
      });
    const failed = () =>
      new ServiceError("MINT_FAILED", "取引に失敗しました。", 422, {
        txHash,
      });
    let receipt = await chain.receipt(txHash);
    if (!receipt && request.status === "failed") throw failed();
    if (!receipt) {
      const decision = await gateway.submit({
        txHash,
        rawTx: bytesToHex(request.rawTx),
      });
      if (decision === "accepted")
        receipt = await chain.wait(txHash).catch(() => undefined);
      else receipt = await chain.receipt(txHash);
      if (!receipt) {
        if (
          decision === "rejected" ||
          (decision === "nonce_used" && (await chain.replaced(request)))
        ) {
          await database.db
            .update(mintRequests)
            .set({ status: "failed", blockHash: null })
            .where(eq(mintRequests.id, request.id));
          throw failed();
        }
        throw pending();
      }
    }
    const status = receipt.status === "success" ? "confirmed" : "failed";
    await database.db
      .update(mintRequests)
      .set({ status, blockHash: toBytes(receipt.blockHash) })
      .where(eq(mintRequests.id, request.id));
    if (status === "failed") throw failed();
    return { txHash, status };
  }

  async function existing(key: string, input: OperationInput) {
    const recipient = toBytes(input.to);
    const [record] = await database.db
      .select()
      .from(mintRequests)
      .where(eq(mintRequests.id, key));
    if (
      record &&
      (record.token !== input.token ||
        record.amount !== input.amount ||
        !record.recipient.equals(recipient))
    )
      throw new ServiceError(
        "MINT_KEY_CONFLICT",
        "同じ操作 ID に異なる入力が指定されました。",
        409,
      );

    return record;
  }

  return {
    async resume(key: string, input: OperationInput) {
      const record = await existing(key, input);
      return record ? settle(record) : undefined;
    },
    async submit(
      key: string,
      input: OperationInput,
      prepare: () => ReturnType<typeof chain.build>,
    ) {
      const record = await existing(key, input);
      if (record) return settle(record);
      const [pending] = await database.db
        .select()
        .from(mintRequests)
        .where(eq(mintRequests.status, "pending"));
      if (pending) {
        try {
          await settle(pending);
        } catch (error) {
          if (!(error instanceof ServiceError) || error.code !== "MINT_FAILED")
            throw error;
        }
      }
      const [prepared] = await database.db
        .insert(mintRequests)
        .values({
          id: key,
          token: input.token,
          recipient: toBytes(input.to),
          amount: input.amount,
          ...(await prepare()),
        })
        .returning();
      return settle(prepared);
    },
  };
}
