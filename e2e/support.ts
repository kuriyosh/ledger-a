import { setTimeout } from "node:timers/promises";
import type { Address, Hash } from "viem";
import { requestId } from "../packages/shared/src/intent.ts";

const origin = "http://127.0.0.1:13000";

export async function api<T>(
  service: string,
  path: string,
  options: {
    body?: object;
    token?: string;
    method?: "POST";
    status?: number;
  } = {},
): Promise<T> {
  const needsId =
    /\/(?:kyc\/approve|suspend|reinstate|me\/transfers|me\/swaps|issuer\/mint|issue|deposit)$/.test(
      path,
    ) &&
    (options.method === "POST" || !!options.body);
  const body = needsId
    ? { requestId: requestId(), ...options.body }
    : options.body;
  // Treasury registration and quote updates can outlast the HTTP wait. Retry with the same request ID.
  const deadline = Date.now() + 360_000;
  for (;;) {
    const response = await fetch(new URL(`/api/${service}${path}`, origin), {
      method: options.method ?? (options.body === undefined ? "GET" : "POST"),
      headers: {
        Accept: "application/json",
        ...(body && { "Content-Type": "application/json" }),
        ...(options.token && { Authorization: `Bearer ${options.token}` }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
    });
    const data = await response.json();
    if (
      response.status === 503 &&
      body &&
      "requestId" in body &&
      ["PENDING", "MINT_PENDING", "TREASURY_UNAVAILABLE"].includes(
        data?.error?.code,
      ) &&
      Date.now() < deadline
    ) {
      await setTimeout(1000);
      continue;
    }
    if (
      options.status === undefined
        ? !response.ok
        : response.status !== options.status
    ) {
      throw new Error(
        `${service + path} returned ${response.status} (${data?.error?.code ?? "unexpected response"})`,
      );
    }
    return data as T;
  }
}

export const treasuryStatus = (bank: "a" | "b") =>
  api<{
    issuer: Address;
    address: Address;
    balance: string;
    balances: Record<"JPYLA" | "USDLA", string>;
  }>("demo", `/v1/treasury/${bank}`);

export const issueJpyla = (bank: "a" | "b", amount: string, id = requestId()) =>
  api<{ txHash: Hash }>("demo", `/v1/treasury/${bank}/issue`, {
    body: { amount, requestId: id },
  });

export const depositJpyla = (
  bank: "a" | "b",
  to: string,
  amount: string,
  id = requestId(),
) =>
  api<{ txHash: Hash }>("demo", `/v1/treasury/${bank}/deposit`, {
    body: { to, amount, requestId: id },
  });

export async function waitFor<T>(
  check: () => Promise<T | undefined>,
  message: string,
  timeout = 360_000,
) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result !== undefined) return result;
    await setTimeout(1000);
  } while (Date.now() < deadline);
  throw new Error(message);
}
