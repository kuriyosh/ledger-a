import { setTimeout as sleep } from "node:timers/promises";
import { ServiceError } from "@ledgera/shared/errors";
import { logService } from "@ledgera/shared/server";
import { zeroHash } from "viem";
import type { registryChain } from "./chain.ts";
import type { RegistryAction, RegistryRequest, VaspStore } from "./db/store.ts";
import type { IntentStore } from "./intents.ts";

export function customerService(
  store: VaspStore,
  chain: Pick<
    ReturnType<typeof registryChain>,
    "build" | "registrationIncluded"
  >,
  intents: Pick<IntentStore, "forward" | "finality" | "status">,
  validityDays: number,
) {
  async function processRequest(pending: RegistryRequest, timeout = 6000) {
    const decision = await intents.forward(pending.payload, pending.requestId);
    const registering = pending.action === "register";
    const txHash = decision.status === "accepted" ? decision.txHash : undefined;
    const result = txHash
      ? await intents.finality(txHash, registering ? 0 : timeout)
      : null;
    if (!result && decision.status !== "rejected") {
      if (!registering)
        throw new ServiceError(
          "REGISTRY_PENDING",
          "Registry operation pending",
          503,
          { requestId: pending.requestId },
        );
      if (txHash)
        await store.updateRegistration(
          pending,
          await chain.registrationIncluded(txHash),
        );
      return {
        customer: await store.customer(pending.customerId),
        txHash: txHash ?? null,
      };
    }
    const success = result?.status === "0x1";
    const errorCode =
      decision.status === "rejected"
        ? decision.code
        : result?.excluded
          ? "EXCLUDED"
          : "REVERTED";
    const customer = await store.settleRegistry(pending, {
      success,
      txHash,
      errorCode,
      blockNumber: BigInt(result?.blockNumber ?? 0),
      blockHash: result?.blockHash ?? zeroHash,
    });
    if (!success)
      throw new ServiceError(errorCode, "Registry operation failed", 422, {
        requestId: pending.requestId,
        txHash,
      });
    return { customer, txHash: txHash ?? null };
  }
  async function mutate(id: string, action: RegistryAction, requestId: string) {
    const pending = await store.prepareRegistry(
      id,
      action,
      validityDays,
      (address, until) => chain.build(action, address, until, requestId),
      requestId,
    );
    if (pending) return processRequest(pending);
    const { outcome } = await intents.status("admin", requestId);
    if (outcome?.errorCode)
      throw new ServiceError(
        outcome.errorCode,
        "Registry operation failed",
        422,
        { requestId },
      );
    return {
      customer: await store.customer(id),
      txHash: outcome?.txHash ?? null,
    };
  }
  async function poll(signal: AbortSignal) {
    let cursor: string | undefined;
    while (!signal.aborted) {
      try {
        const pending = await store.nextRegistryRequest(cursor);
        cursor = pending?.customerId;
        if (pending) await processRequest(pending, 0);
      } catch (error) {
        if (
          !(error instanceof ServiceError && error.code === "REGISTRY_PENDING")
        )
          logService("vasp", "error", "Registry reconciliation failed", null);
      }
      await sleep(500);
    }
  }
  return { mutate, poll };
}
