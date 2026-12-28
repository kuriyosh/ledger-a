import { kycRegistryAbi } from "@ledgera/abis";
import { type Deployment, defineLedgerChain } from "@ledgera/config";
import { receiptGenesisHash } from "@ledgera/shared/receipt";
import {
  type Address,
  createPublicClient,
  getAddress,
  type Hex,
  http,
  parseAbiItem,
} from "viem";
import { z } from "zod";
import type { AuditBlock } from "./checks.ts";

const hash = z
  .string()
  .regex(/^0x[a-fA-F0-9]{64}$/)
  .transform((value) => value.toLowerCase() as Hex);
export const uint64 = z
  .string()
  .regex(/^\d{1,20}$/)
  .transform(BigInt)
  .refine((value) => value <= 0xffff_ffff_ffff_ffffn);
const bytes = z
  .string()
  .regex(/^0x(?:[a-fA-F0-9]{2})*$/)
  .transform((value) => value.toLowerCase() as Hex);
export const receiptSchema = z.object({
  seq: uint64.refine((value) => value > 0n),
  txHash: hash,
  sender: z
    .string()
    .regex(/^0x[a-fA-F0-9]{40}$/)
    .transform((value) => getAddress(value.toLowerCase())),
  receivedAtMs: uint64,
  prevHash: hash,
  entryHash: hash,
  signature: bytes,
  rawTx: bytes,
  forwardStatus: z.string(),
  forwardError: z.string().nullable(),
});
const headSchema = z.object({ seq: uint64, entryHash: hash });

export function sequencerSource(url: string) {
  async function request(path: string, signal: AbortSignal): Promise<unknown> {
    const response = await fetch(new URL(path, url), {
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    });
    if (!response.ok)
      throw new Error(`Sequencer returned HTTP ${response.status}`);
    return response.json();
  }
  return {
    async head(signal: AbortSignal) {
      return headSchema.parse(await request("/v1/log/head", signal));
    },
    async page(fromSeq: bigint, signal: AbortSignal) {
      const result = await request(
        `/v1/log?fromSeq=${fromSeq}&limit=1000`,
        signal,
      );
      return z
        .object({ entries: z.array(receiptSchema).max(1000) })
        .parse(result).entries;
    },
  };
}

function headerCommitment(block: { extraData: Hex; transactions: unknown[] }) {
  const range = z
    .object({
      ledgerAReceiptRange: z
        .object({ from: z.int().positive(), to: z.int().positive() })
        .nullable(),
    })
    .parse(block).ledgerAReceiptRange;
  if (!range) {
    if (block.transactions.length)
      throw new Error("Missing receipt commitment");
    return [];
  }
  return [
    {
      fromSeq: BigInt(range.from),
      toSeq: BigInt(range.to),
      headHash: hash.parse(block.extraData),
    },
  ];
}

export function auditSource(deployment: Deployment, url: string) {
  const chain = defineLedgerChain(deployment.chainId, url);
  const client = createPublicClient({
    chain,
    cacheTime: 0,
    transport: http(url, { timeout: 5_000, retryCount: 0 }),
  });
  const contracts = deployment.contracts;
  return {
    chainId: () => client.getChainId(),
    tip: async () =>
      deployment.environment === "op"
        ? (await client.getBlock({ blockTag: "finalized" })).number
        : client.getBlockNumber(),
    async blockHash(number: bigint) {
      return (await client.getBlock({ blockNumber: number })).hash;
    },
    async policy() {
      const domain = {
        chainId: deployment.chainId,
        verifyingContract: deployment.receiptSigner,
      };
      return {
        ...domain,
        genesisHash: receiptGenesisHash(domain),
        ...(deployment.environment === "op" && { commitDeadlineMs: 120_000n }),
        receiptSigner: deployment.receiptSigner,
      };
    },
    async readSender(
      sender: Address,
      block: Pick<AuditBlock, "number" | "hash">,
    ) {
      const canonical = {
        blockHash: block.hash,
        requireCanonical: true,
      } as const;
      const [active, balance] = await Promise.all([
        client.readContract({
          address: contracts.kycRegistry,
          abi: kycRegistryAbi,
          functionName: "isActive",
          args: [sender],
          ...canonical,
        }),
        client.getBalance({ address: sender, ...canonical }),
      ]);
      return { active, balance };
    },
    async blocks(from: bigint, to: bigint) {
      const blocks: AuditBlock[] = [];
      for (let start = from; start <= to; start += 16n) {
        const batch = Array.from(
          { length: 16 },
          (_, i) => start + BigInt(i),
        ).filter((number) => number <= to);
        const fetched = await Promise.all(
          batch.map((blockNumber) =>
            client.getBlock({ blockNumber, includeTransactions: true }),
          ),
        );
        blocks.push(
          ...fetched.map(
            (block): AuditBlock => ({
              number: block.number,
              hash: block.hash,
              parentHash: block.parentHash,
              timestampMs: block.timestamp * 1000n,
              transactions: block.transactions.map((transaction) => ({
                hash: transaction.hash,
                ...(deployment.environment === "op" &&
                  transaction.typeHex === "0x7e" && { protocol: true }),
              })),
              commitments:
                deployment.environment === "op" ? [] : headerCommitment(block),
            }),
          ),
        );
      }
      if (deployment.receiptLog) {
        const byHash = new Map(blocks.map((block) => [block.hash, block]));
        const logs = await client.getLogs({
          address: deployment.receiptLog,
          event: parseAbiItem(
            "event Committed(uint64 fromSeq,uint64 toSeq,bytes32 headHash)",
          ),
          fromBlock: from,
          toBlock: to,
          strict: true,
        });
        for (const log of logs) {
          const block = byHash.get(log.blockHash);
          const tx = block?.transactions[log.transactionIndex];
          if (!block || tx?.hash !== log.transactionHash)
            throw new Error("L2 changed during receipt audit");
          tx.protocol = true;
          block.commitments.push(log.args);
        }
      }
      return blocks;
    },
  };
}
