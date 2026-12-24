import { kycRegistryAbi } from "@ledgera/abis";
import type { Deployment } from "@ledgera/config";
import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import type { serviceApp } from "@ledgera/shared/server";
import { encodeFunctionData, getAddress, type LocalAccount } from "viem";
import { z } from "zod";
import type { registryChain } from "./chain.ts";
import { exclusiveOrder } from "./db/pending.ts";
import type { IntentStore } from "./intents.ts";

export function treasuryRoutes(
  app: ReturnType<typeof serviceApp>,
  db: Awaited<ReturnType<typeof openDatabase>>["db"],
  key: string,
  admin: LocalAccount,
  treasury: LocalAccount,
  chain: ReturnType<typeof registryChain>,
  network: Deployment,
  vaspId: number,
  intents: IntentStore,
) {
  const schema = z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("register"), requestId: z.uuidv7() }),
    z.strictObject({
      action: z.literal("deposit"),
      requestId: z.uuidv7(),
      token: z.enum(["tJPY", "tUSD"]).optional(),
      to: z
        .string()
        .regex(/^0x[0-9a-fA-F]{40}$/)
        .transform((v) => getAddress(v)),
      amount: z.string().regex(/^[1-9]\d{0,77}$/),
    }),
  ]);
  app.post("/internal/treasury", async (c) => {
    if (c.req.header("Authorization") !== `Bearer ${key}`)
      throw new ServiceError("UNAUTHORIZED", "Demo token required", 401);
    const input = schema.parse(await c.req.json());
    const id = input.requestId;
    const result = await exclusiveOrder(
      db,
      intents,
      id,
      "demo",
      `treasury:${input.action}`,
      input,
      async () => {
        if (input.action === "deposit") {
          const owner = await chain.account(input.to);
          if (owner.vaspId !== vaspId || owner.kind !== 1 || owner.status !== 1)
            throw new ServiceError(
              "DEPOSIT_CUSTOMER_NOT_ELIGIBLE",
              "自社の顧客を指定してください。",
              409,
            );
        }
        const register = input.action === "register";
        const signer = register ? admin : treasury;
        const plan =
          input.action === "register"
            ? await chain.reader.sign(signer, id, {
                to: network.contracts.kycRegistry,
                gas: 400000n,
                data: encodeFunctionData({
                  abi: kycRegistryAbi,
                  functionName: "registerAccount",
                  args: [treasury.address, 2, 0n],
                }),
              })
            : await chain.reader.plan(
                signer,
                id,
                network.contracts[input.token ?? "tJPY"],
                input.to,
                BigInt(input.amount),
              );
        return plan.request;
      },
    );
    if (result.status === "rejected")
      throw new ServiceError(result.code, "Treasury operation rejected", 422);
    if (result.status !== "accepted" || !result.receipt)
      throw new ServiceError("PENDING", "Treasury operation pending", 503);
    if (result.receipt.status !== "0x1")
      throw new ServiceError(
        result.receipt.excluded ? "EXCLUDED" : "REVERTED",
        "Treasury operation failed",
        422,
      );
    return c.json({
      requestId: id,
      txHash: result.txHash,
      status: "confirmed",
    });
  });
}
