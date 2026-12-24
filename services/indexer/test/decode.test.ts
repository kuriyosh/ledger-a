import { ledgerForwarderAbi, managedCurrencyAbi } from "@ledgera/abis";
import {
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  zeroAddress,
  zeroHash,
} from "viem";
import { expect, test } from "vitest";
import { decoder } from "../src/decode.ts";

export const address = (index: number) =>
  `0x${index.toString(16).padStart(40, "0")}` as Address;

export const contracts = {
  exchangeExecutor: address(1),
  exchangeRegistry: address(21),
  currencyRegistry: address(22),
  mockUsdc: address(23),
  consortiumSafe: address(2),
  kycRegistry: address(4),
  ledgerForwarder: address(5),
  tJPY: address(7),
  tUSD: address(8),
  travelRuleCompliance: address(9),
};

test("decodes known calls, Forwarder signers, and ABI amounts with full precision", () => {
  const receiver = address(16);
  const signer = address(11);
  const amount = (1n << 255n) + 1n;
  const data = encodeFunctionData({
    abi: managedCurrencyAbi,
    functionName: "transferWithChainHash",
    args: [signer, receiver, amount, zeroHash, "0x"],
  });
  const input = encodeFunctionData({
    abi: ledgerForwarderAbi,
    functionName: "executeAll",
    args: [
      [
        {
          from: signer,
          to: contracts.tUSD,
          deadline: 17,
          requestId: "0x00000000000000000000000000000001" as const,
          prevChainHash:
            "0x0000000000000000000000000000000000000000000000000000000000000000" as const,
          value: 0n,
          gas: 1n,
          data,
          signature: "0xab",
        },
      ],
    ],
  });
  const result = decoder(contracts)({
    type: 2,
    from: address(12),
    to: contracts.ledgerForwarder,
    input,
    logs: [],
  });
  expect(result).toMatchObject({
    kind: "TOKEN_TRANSFER",
    call: {
      contract: "LedgerForwarder",
      function: "executeAll",
      inner: [
        {
          signer,
          to: contracts.tUSD,
          contract: "tUSD",
          function: "transferWithChainHash",
          args: { to: receiver, amount: amount.toString() },
        },
      ],
    },
  });
  expect(() => JSON.stringify(result)).not.toThrow();
});

test("only recognizes ERC20 events emitted by the deployed tokens", () => {
  const recipient = address(11);
  const topics = encodeEventTopics({
    abi: managedCurrencyAbi,
    eventName: "Transfer",
    args: { from: zeroAddress, to: recipient },
  });
  const log = {
    topics: topics.filter((topic) => typeof topic === "string"),
    data: encodeAbiParameters([{ type: "uint256" }], [9n]),
    logIndex: 1,
  };
  const result = decoder(contracts)({
    type: 2,
    from: address(12),
    to: address(13),
    input: "0x",
    logs: [
      { ...log, address: address(13) },
      { ...log, address: contracts.tUSD, logIndex: 2 },
    ],
  });
  expect(result).toEqual({
    kind: "TOKEN_MINT",
    call: undefined,
    events: [
      {
        contract: "tUSD",
        name: "Transfer",
        logIndex: 2,
        args: { from: zeroAddress, to: recipient, value: "9" },
      },
    ],
  });
});
