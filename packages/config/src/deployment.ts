import { readFile } from "node:fs/promises";
import { getAddress, isAddress, zeroAddress } from "viem";
import { z } from "zod";

const address = z
  .string()
  .refine(
    (value) => isAddress(value, { strict: false }) && value !== zeroAddress,
    {
      message: "Expected a nonzero Ethereum address",
    },
  )
  .transform((value) => getAddress(value));

export const deploymentSchema = z
  .object({
    environment: z.enum(["raft", "op"]),
    receiptLog: address.optional(),
    bootstrapHash: z
      .templateLiteral(["0x", z.string().regex(/^[0-9a-f]{64}$/)])
      .optional(),
    chainId: z.int().positive(),
    receiptSigner: address,
    relay: z.object({
      gateway: address,
      tokens: z.array(address).length(2),
      registry: address,
      customerImplementation: address,
      exchangeExecutor: address,
      exchangeRegistry: address,
      mockUsdc: address,
      forwarder: address,
      salt: z.templateLiteral(["0x", z.string().regex(/^[0-9a-f]{64}$/)]),
      signers: z.record(z.string(), address),
    }),
    enforcementBlock: z.int().nonnegative(),
    auditStartBlock: z.int().positive(),
    contracts: z.object({
      kycRegistry: address,
      blocklist: address,
      ledgerForwarder: address,
      tJPY: address,
      tUSD: address,
      exchangeExecutor: address,
      exchangeRegistry: address,
      currencyRegistry: address,
      mockUsdc: address,
      consortiumSafe: address,
    }),
    vasps: z.object({
      network: z.literal(0),
      a: z.literal(1),
      b: z.literal(2),
    }),
  })
  .refine(
    (value) =>
      value.environment === "op"
        ? !!value.bootstrapHash &&
          !!value.receiptLog &&
          value.auditStartBlock > value.enforcementBlock
        : !value.receiptLog && value.auditStartBlock === 1,
    "Invalid chain audit configuration",
  );

export type Deployment = z.infer<typeof deploymentSchema>;

export async function readDeployment(path: string): Promise<Deployment> {
  return deploymentSchema.parse(JSON.parse(await readFile(path, "utf8")));
}
