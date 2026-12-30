import {
  contractRegistryAbi,
  ledgerForwarderAbi,
  ledgerTokenAbi,
} from "@ledgera/abis";
import {
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  zeroAddress,
} from "viem";
import { expect, test } from "vitest";
import { decoder } from "../src/decode.ts";

export const address = (index: number) =>
  `0x${index.toString(16).padStart(40, "0")}` as Address;

export const contracts = {
  exchangeExecutor: address(1),
  exchangeRegistry: address(21),
  contractRegistry: address(22),
  mockUsdc: address(23),
  consortiumSafe: address(2),
  kycRegistry: address(4),
  blocklist: address(6),
  ledgerForwarder: address(5),
  JPYLA: address(7),
  USDLA: address(8),
};

test("decodes known calls, Forwarder signers, and ABI amounts with full precision", () => {
  const receiver = address(16);
  const signer = address(11);
  const amount = (1n << 255n) + 1n;
  const data = encodeFunctionData({
    abi: ledgerTokenAbi,
    functionName: "transfer",
    args: [receiver, amount],
  });
  const input = encodeFunctionData({
    abi: ledgerForwarderAbi,
    functionName: "executeAll",
    args: [
      [
        {
          from: signer,
          to: contracts.USDLA,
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
          to: contracts.USDLA,
          contract: "USDLA",
          function: "transfer",
          args: { to: receiver, value: amount.toString() },
        },
      ],
    },
  });
  expect(() => JSON.stringify(result)).not.toThrow();
});

test("identifies checker registration and the checker used by the Forwarder", () => {
  const checker = address(30);
  const target = contracts.JPYLA;
  const decode = decoder(contracts);
  const registration = decode({
    type: 2,
    from: contracts.consortiumSafe,
    to: contracts.contractRegistry,
    input: encodeFunctionData({
      abi: contractRegistryAbi,
      functionName: "setContract",
      args: [target, 1, checker, true],
    }),
    logs: [],
  });
  expect(registration).toMatchObject({
    kind: "REGISTRY_UPDATE",
    call: { contract: "ContractRegistry", args: { target, checker } },
  });
  const args = {
    requestId: "0x00000000000000000000000000000001",
    target,
    checker,
  } as const;
  const topics = encodeEventTopics({
    abi: ledgerForwarderAbi,
    eventName: "AmlCheckPassed",
    args,
  });
  const result = decode({
    type: 2,
    from: address(12),
    to: contracts.ledgerForwarder,
    input: "0x",
    logs: [
      {
        address: contracts.ledgerForwarder,
        topics: topics.filter((topic) => typeof topic === "string"),
        data: "0x",
        logIndex: 0,
      },
    ],
  });
  expect(result.events).toEqual([
    { contract: "ledgerForwarder", name: "AmlCheckPassed", logIndex: 0, args },
  ]);
});

test("only recognizes ERC20 events emitted by the deployed tokens", () => {
  const recipient = address(11);
  const topics = encodeEventTopics({
    abi: ledgerTokenAbi,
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
      { ...log, address: contracts.USDLA, logIndex: 2 },
    ],
  });
  expect(result).toEqual({
    kind: "TOKEN_MINT",
    call: undefined,
    events: [
      {
        contract: "USDLA",
        name: "Transfer",
        logIndex: 2,
        args: { from: zeroAddress, to: recipient, value: "9" },
      },
    ],
  });
});
