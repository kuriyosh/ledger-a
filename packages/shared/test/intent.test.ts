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
      swap: zeroAddress,
      gateway: zeroAddress,
      signers: {},
    },
  };
  const input = calldata({ ...vector.message, signature: vector.signature });
  const intent = {
    vaspId: 1,
    requestId: "0193f836-a000-7000-8000-000000000001",
    vaspSeq: 1,
    prevHash: zeroHash,
    sender: vector.message.from,
    payloadHash: payloadHash("0", input),
    deadline: vector.message.deadline,
  };
  expect(intent.payloadHash).toBe(
    "0x03435eec67d16baebe65546eee825fd6384366f8761e420f2c252ef79ef9410f",
  );
  expect(digest(network, "VaspIntent", intent)).toBe(
    "0x2860aa0b269853561c47abd482b8555f3a36d706f71ddc6230615db7af864105",
  );
  expect(
    intentSchema.safeParse({ ...intent, requestId: requestId() }).success,
  ).toBe(true);
  expect(
    intentSchema.safeParse({ ...intent, requestId: crypto.randomUUID() })
      .success,
  ).toBe(false);
});
