import { ledgerForwarderAbi, ledgerTokenAbi } from "@ledgera/abis";
import type { Deployment } from "@ledgera/config";
import { hashForwardRequest } from "@ledgera/shared/forward-request";
import {
  encodeAbiParameters,
  encodeEventTopics,
  type Hex,
  zeroHash,
} from "viem";
import { expect, test } from "vitest";
import type { ForwardPayload } from "../src/db/transfers.ts";
import { transferChain } from "../src/transfer-chain.ts";
import { transferRef } from "../src/travel-rule-model.ts";

const forwarder: Hex = "0x1111111111111111111111111111111111111111";
const sender = "0x2222222222222222222222222222222222222222";
const token: Hex = "0x3333333333333333333333333333333333333333";
const beneficiary = "0x4444444444444444444444444444444444444444";
const wrapper = "0x5555555555555555555555555555555555555555";
const payload: ForwardPayload = {
  from: sender,
  to: token,
  value: "0",
  gas: "200000",
  deadline: 1_800_000_000,
  requestId: "0x00000000000000000000000000000001" as const,
  prevChainHash:
    "0x0000000000000000000000000000000000000000000000000000000000000000" as const,
  data: "0x1234",
  signature: "0x01",
};
const transferTopics = encodeEventTopics({
  abi: ledgerTokenAbi,
  eventName: "Transfer",
  args: { from: sender, to: beneficiary },
});
const forwardTopics = encodeEventTopics({
  abi: ledgerForwarderAbi,
  eventName: "ChainHashUpdated",
  args: {
    signer: sender,
    requestId: payload.requestId,
    prevChainHash: payload.prevChainHash,
  },
});

function transfer(logIndex: number) {
  return {
    address: token,
    topics: transferTopics,
    logIndex,
    data: encodeAbiParameters([{ type: "uint256" }], [25n]),
  };
}
function forward(logIndex: number, valid: boolean) {
  const next = hashForwardRequest(
    { chainId: 31337, verifyingContract: forwarder },
    { ...payload, value: 0n, gas: BigInt(payload.gas) },
  );
  return {
    address: forwarder,
    topics: forwardTopics,
    logIndex,
    data: encodeAbiParameters([{ type: "bytes32" }], [valid ? next : zeroHash]),
  };
}
function reader(
  logs: Array<{ address: Hex; data: Hex; logIndex: number }>,
  timestamp = BigInt(payload.deadline),
) {
  const deployment: Deployment = {
    environment: "op",
    receiptLog: wrapper,
    bootstrapHash: `0x${"1".repeat(64)}`,
    receiptSigner: wrapper,
    chainId: 31337,
    relay: {
      gateway: sender,
      tokens: [token, token],
      registry: token,
      exchangeExecutor: token,
      exchangeRegistry: token,
      mockUsdc: token,
      forwarder,
      salt: `0x${"0".repeat(64)}`,
      signers: { "1": sender },
    },
    enforcementBlock: 1,
    auditStartBlock: 2,
    vasps: { network: 0, a: 1, b: 2 },
    contracts: {
      ledgerForwarder: forwarder,
      USDLA: token,
      JPYLA: sender,
      kycRegistry: wrapper,
      blocklist: wrapper,
      exchangeExecutor: wrapper,
      exchangeRegistry: wrapper,
      currencyRegistry: wrapper,
      mockUsdc: wrapper,
      consortiumSafe: wrapper,
    },
  };
  const client = {
    getBlock: async () => ({ number: 10n, hash: zeroHash, timestamp }),
    readContract: async () => payload.prevChainHash,
    getTransaction: async () => ({
      hash: zeroHash,
      blockHash: zeroHash,
      to: wrapper,
      input: "0x00",
    }),
    getTransactionReceipt: async () => ({
      transactionHash: zeroHash,
      blockHash: zeroHash,
      blockNumber: 10n,
      status: "success",
      logs,
    }),
  } as unknown as Parameters<typeof transferChain>[0];
  return transferChain(client, deployment, 1);
}

test("anchors expiry to the block strictly after the signed deadline", async () => {
  const atDeadline = reader([]);
  expect(await atDeadline.finalizedRequest(payload, 1n)).toBeUndefined();
  const expired = reader([], BigInt(payload.deadline) + 1n);
  expect(await expired.finalizedRequest(payload, 1n)).toEqual({
    status: "expired",
    blockNumber: 10n,
    blockHash: zeroHash,
  });
});

function read(logs: Parameters<typeof reader>[0]) {
  return reader(logs).execution(zeroHash, payload, beneficiary, 25n);
}

test("requires the matching signer and request ID for an identical ERC-20 payment", async () => {
  const proof = {
    refId: transferRef(payload.requestId, sender, beneficiary, token, 25n),
    originator: sender,
    beneficiary,
    token,
    amount: "25",
    originatorVaspId: 1,
    beneficiaryVaspId: 2,
    expiry: payload.deadline,
  } as const;
  const movement = transfer(1);
  const update = forward(2, true);
  const chain = reader([movement, update]);
  await expect(chain.travelEvent(zeroHash, proof)).resolves.toBe(true);
  await expect(
    chain.travelEvent(zeroHash, { ...proof, expiry: payload.deadline - 1 }),
  ).resolves.toBe(false);
  await expect(
    chain.travelEvent(zeroHash, {
      ...proof,
      refId: transferRef(
        "0x00000000000000000000000000000002",
        sender,
        beneficiary,
        token,
        25n,
      ),
    }),
  ).resolves.toBe(false);
  await expect(
    reader([movement, { ...update, address: wrapper }]).travelEvent(
      zeroHash,
      proof,
    ),
  ).resolves.toBe(false);
  await expect(
    reader([movement, forward(3, true)]).travelEvent(zeroHash, proof),
  ).resolves.toBe(false);
});

test("binds a forwarded movement to the exact chain update even for an indirect call", async () => {
  await expect(
    read([forward(1, false), transfer(2), forward(3, true)]),
  ).resolves.toMatchObject({
    matches: false,
    executed: true,
    logIndex: 2,
  });
  await expect(
    read([transfer(1), forward(2, false), forward(3, true)]),
  ).resolves.toMatchObject({
    matches: false,
    executed: true,
    logIndex: undefined,
  });
  await expect(read([transfer(1), forward(2, false)])).resolves.toMatchObject({
    matches: false,
    executed: false,
    logIndex: undefined,
  });
});
