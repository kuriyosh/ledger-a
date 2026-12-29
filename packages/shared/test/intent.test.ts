import { readFileSync } from "node:fs";
import { zeroAddress, zeroHash } from "viem";
import { expect, test } from "vitest";
import {
  calldata,
  digest,
  intentSchema,
  payloadHash,
  requestId,
} from "../src/intent.ts";

test("UUIDv7, ABI payload and EIP-712 intent match the published vectors", () => {
  const vector = JSON.parse(
    readFileSync(
      new URL("./vectors/forward-request.json", import.meta.url),
      "utf8",
    ),
  );
  const network = {
    chainId: 31337,
    relay: {
      salt: zeroHash,
      forwarder: vector.domain.verifyingContract,
      tokens: [],
      registry: zeroAddress,
      ledgerAccountImplementation: zeroAddress,
      exchangeExecutor: zeroAddress,
      exchangeRegistry: zeroAddress,
      mockUsdc: zeroAddress,
      gateway: zeroAddress,
      signers: {},
    },
  };
  const input = calldata({ ...vector.message, signature: vector.signature });
  const intent = {
    vaspId: 1,
    requestId: "0193f836-a000-7000-8000-000000000001",
    sender: vector.message.from,
    payloadHash: payloadHash(input),
    deadline: vector.message.deadline,
  };
  expect(intent.payloadHash).toBe(
    "0x343bea8b5b4d6d857acdd7911d04cd14ea69c6b68f70ad663e0232ca3e2549a2",
  );
  expect(digest(network, "RelayRequest", intent)).toBe(
    "0xb61afba401bdcc754f8e98f04471bd325f6b4b97c9b7bad63b18658df747897a",
  );
  expect(
    intentSchema.safeParse({ ...intent, requestId: requestId() }).success,
  ).toBe(true);
  expect(
    intentSchema.safeParse({ ...intent, requestId: crypto.randomUUID() })
      .success,
  ).toBe(false);
});
