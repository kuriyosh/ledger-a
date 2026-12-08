import { ledgerTokenAbi } from "@ledgera/abis";
import { decodeFunctionData } from "viem";
import { expect, test } from "vitest";
import { enforcementCall, enforcementInput } from "../src/enforcement-demo.ts";

const tokens = {
  tJPY: "0x1111111111111111111111111111111111111111",
  tUSD: "0x2222222222222222222222222222222222222222",
} as const;
const sender = "0x3333333333333333333333333333333333333333";
const recipient = "0x4444444444444444444444444444444444444444";

test.each(["direct", "gateway"])(
  "uses the form's recipient, token and amount for %s submissions",
  (route) => {
    const input = enforcementInput.parse({
      route,
      action: "token-transfer",
      toAddress: recipient,
      token: "tJPY",
      amount: "7500000",
    });
    const call = enforcementCall(input, tokens, sender);
    expect(call.to).toBe(tokens.tJPY);
    expect(call.value).toBe(0n);
    expect(
      decodeFunctionData({ abi: ledgerTokenAbi, data: call.data }),
    ).toEqual({
      functionName: "transfer",
      args: [recipient, 7_500_000n],
    });
  },
);

test("keeps existing fixed-parameter token probes compatible", () => {
  const input = enforcementInput.parse({
    route: "direct",
    action: "token-transfer",
  });
  const call = enforcementCall(input, tokens, sender);
  expect(call.to).toBe(tokens.tUSD);
  expect(decodeFunctionData({ abi: ledgerTokenAbi, data: call.data })).toEqual({
    functionName: "transfer",
    args: [sender, 1_000_000n],
  });
});

test.each([
  { toAddress: "not-an-address" },
  { token: "ETH" },
  { amount: "0" },
  { amount: "-1" },
  { amount: "1.5" },
  { amount: (1n << 256n).toString() },
  { action: "deploy", toAddress: recipient },
  { action: "eth-transfer", amount: "1000000000000000000" },
  { contract: recipient },
])("rejects invalid transfer parameters: %j", (input) => {
  expect(
    enforcementInput.safeParse({
      route: "direct",
      action: "token-transfer",
      ...input,
    }).success,
  ).toBe(false);
});

test("keeps native-currency and contract probes constrained", () => {
  expect(
    enforcementCall(
      enforcementInput.parse({ route: "direct", action: "eth-transfer" }),
      tokens,
      sender,
    ),
  ).toEqual({
    to: sender,
    value: 1n,
    data: "0x",
  });
  expect(
    enforcementCall(
      enforcementInput.parse({ route: "direct", action: "deploy" }),
      tokens,
      sender,
    ),
  ).toEqual({
    value: 0n,
    data: "0x60006000f3",
  });
});
