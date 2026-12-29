import { kycRegistryAbi, ledgerTokenAbi } from "@ledgera/abis";
import type { Deployment } from "@ledgera/config";
import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import type { ledgerSigner } from "@ledgera/shared/forward-request";
import type { serviceApp } from "@ledgera/shared/server";
import { encodeFunctionData, getAddress } from "viem";
import { z } from "zod";
import type { registryChain } from "./chain.ts";
import { claim, type IntentStore } from "./intents.ts";

export function treasuryRoutes(
  app: ReturnType<typeof serviceApp>,
  db: Awaited<ReturnType<typeof openDatabase>>["db"],
  key: string,
  treasury: ReturnType<typeof ledgerSigner>,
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
      token: z.enum(["JPYLA", "USDLA"]).optional(),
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
    await db.transaction((tx) =>
      claim(tx, id, "demo", `treasury:${input.action}`, id, input),
    );
    const previous = await intents.load(id);
    if (!previous && input.action === "deposit") {
      const owner = await chain.reader.recipient(input.to);
      if (owner.vaspId !== vaspId || !owner.customer || !owner.eligible)
        throw new ServiceError(
          "DEPOSIT_CUSTOMER_NOT_ELIGIBLE",
          "自社の顧客を指定してください。",
          409,
        );
    }
    const register = input.action === "register";
    const data = register
      ? encodeFunctionData({
          abi: kycRegistryAbi,
          functionName: "registerLedgerAccount",
          args: [treasury.signer, 2, 0n],
        })
      : encodeFunctionData({
          abi: ledgerTokenAbi,
          functionName: "transfer",
          args: [input.to, BigInt(input.amount)],
        });
    const result = previous ? await intents.resolve(previous) : await submit();
    async function submit() {
      const call = {
        to: register
          ? network.contracts.kycRegistry
          : network.contracts[input.token ?? "JPYLA"],
        gas: 400000n,
        data,
      };
      const plan = register
        ? await chain.signAdmin(id, call)
        : await chain.reader.sign(treasury, id, call);
      return intents.forward(plan.request, id);
    }
    if (result.status === "rejected")
      throw new ServiceError(result.code, "Treasury operation rejected", 422);
    if (result.status !== "accepted")
      throw new ServiceError("PENDING", "Treasury operation pending", 503);
    const receipt = await intents.finality(result.txHash, 8000);
    if (!receipt)
      throw new ServiceError("PENDING", "Treasury operation pending", 503);
    if (receipt.status !== "0x1")
      throw new ServiceError(
        receipt.excluded ? "EXCLUDED" : "REVERTED",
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
