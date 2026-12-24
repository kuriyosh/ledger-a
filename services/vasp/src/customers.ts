import { setTimeout as sleep } from "node:timers/promises";
import { ServiceError } from "@ledgera/shared/errors";
import { logService } from "@ledgera/shared/server";
import { zeroHash } from "viem";
import type { registryChain } from "./chain.ts";
import type { RegistryAction, RegistryRequest, VaspStore } from "./db/store.ts";
import type { IntentStore } from "./intents.ts";

export function customerService(
  store: VaspStore,
  chain: Pick<ReturnType<typeof registryChain>, "build">,
  intents: Pick<IntentStore, "forward" | "finality" | "status">,
  validityDays: number,
) {
  let tail = Promise.resolve();
  function serialize<T>(action: () => Promise<T>) {
    const result = tail.then(action);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  async function processRequest(pending: RegistryRequest) {
    const decision = await intents.forward(pending.payload, pending.requestId);
    const uncertain = () =>
      new ServiceError("REGISTRY_PENDING", "Registry operation pending", 503, {
        requestId: pending.requestId,
      });
    if (decision.status === "unavailable") throw uncertain();
    const txHash = decision.status === "accepted" ? decision.txHash : undefined;
    const result = txHash ? await intents.finality(txHash, 6000) : null;
    if (txHash && !result) throw uncertain();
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
  function prepare(id: string, action: RegistryAction, requestId: string) {
    return store.prepareRegistry(
      id,
      action,
      validityDays,
      (address, until) => chain.build(action, address, until, requestId),
      requestId,
    );
  }
  async function mutate(id: string, action: RegistryAction, requestId: string) {
    if (action === "suspend") {
      const { customer, outcome } = await store.queueSuspension(id, requestId);
      if (outcome?.errorCode)
        throw new ServiceError(
          outcome.errorCode,
          "Registry operation failed",
          422,
          { requestId },
        );
      return { customer, txHash: outcome?.txHash ?? null, queued: !outcome };
    }
    return serialize(async () => {
      const pending = await prepare(id, action, requestId);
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
    });
  }
  async function poll(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await serialize(async () => {
          let pending = await store.nextRegistryRequest();
          if (!pending) {
            const stop = await store.nextSuspension();
            if (stop)
              pending = await prepare(stop.resource, "suspend", stop.id);
          }
          if (pending) await processRequest(pending);
        });
      } catch {
        logService("vasp", "error", "Registry request pending", null);
      }
      await sleep(500);
    }
  }
  return { mutate, poll };
}
