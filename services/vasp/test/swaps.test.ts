import { ledgerForwarderAbi } from "@ledgera/abis";
import { encodeFunctionData, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import type { Swap } from "../src/db/swaps.ts";
import { type ForwardPayload, transferBytes } from "../src/db/transfers.ts";
import { matchesForwardCall } from "../src/sequencer-relay.ts";
import type { swapChain } from "../src/swap-chain.ts";
import { swapService } from "../src/swaps.ts";

const address = "0x0000000000000000000000000000000000000001";
const signature: Hex = `0x${"12".repeat(65)}`;
const hash: Hex = `0x${"34".repeat(32)}`;
const blockHash: Hex = `0x${"56".repeat(32)}`;
const replacementBlock: Hex = `0x${"78".repeat(32)}`;
const commands: ForwardPayload[] = [
  {
    from: address,
    to: address,
    value: "0",
    gas: "100",
    deadline: 2_000_000_000,
    requestId: "0x00000000000000000000000000000001" as const,
    prevChainHash:
      "0x0000000000000000000000000000000000000000000000000000000000000000" as const,
    data: "0x12",
    signature,
  },
  {
    from: "0x0000000000000000000000000000000000000002",
    to: address,
    value: "0",
    gas: "100",
    deadline: 2_000_000_000,
    requestId: "0x00000000000000000000000000000001" as const,
    prevChainHash:
      "0x0000000000000000000000000000000000000000000000000000000000000000" as const,
    data: "0x56",
    signature,
  },
  {
    from: address,
    to: address,
    value: "0",
    gas: "150",
    deadline: 2_000_000_000,
    requestId: "0x00000000000000000000000000000001" as const,
    prevChainHash:
      "0x0000000000000000000000000000000000000000000000000000000000000000" as const,
    data: "0x34",
    signature,
  },
];

function fixture(initial: Partial<Swap> = {}) {
  let row: Swap = {
    id: "q_1",
    customerId: "A-000001",
    status: "submitted",
    quote: {
      maker: address,
      recipient: address,
      vaspId: 1,
      beneficiaryVaspId: 1,
      exactOutput: false,
      taker: address,
      makerToken: address,
      takerToken: address,
      makerAmount: "1",
      takerAmount: "1",
      expiry: 2_000_000_000,
      nonce: hash,
    },
    quoteHash: transferBytes(hash),
    settledIn: null,
    settledOut: null,
    requestId: "0193f836-a000-7000-8000-000000000001",
    rate: "155.20",
    receiptSeq: null,
    firstReceiptSeq: 2n,
    forwardFirstBlock: 1n,
    forwardRequests: commands,
    txHash: null,
    submittedTxHash: null,
    blockHash: null,
    blockNumber: null,
    errorCode: null,
    simulationError: null,
    revision: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...initial,
  };
  const store: Parameters<typeof swapService>[0] = {
    recordExpired: vi.fn(),
    prepare: vi.fn(),
    pending: vi.fn(async (queue) => (queue === "signed" ? [row] : [])),
    update: vi.fn(async (_, updates) => {
      row = { ...row, ...updates };
      return row;
    }),
  };
  const wallet = { signer: vi.fn() };
  const chain = {
    plan: vi.fn(),
    funding: vi.fn(),
    chainHash: vi.fn().mockResolvedValue(commands[0].prevChainHash),
    finalizedRequest: vi.fn<ReturnType<typeof swapChain>["finalizedRequest"]>(),
    receipt: vi.fn<ReturnType<typeof swapChain>["receipt"]>(),
  };
  const sequencer = {
    head: vi.fn(),
    finality: vi.fn(),
    find: vi.fn(),
    forward: vi.fn(),
  };
  const service = swapService(
    store,
    wallet,
    chain,
    sequencer,
    { exchangeApprovalExpiry: vi.fn() },
    1,
  );
  const tracked = vi.fn().mockResolvedValue(true);
  return {
    store,
    chain,
    sequencer,
    tracked,
    read: () => row,
    replace: (updates: Partial<Swap>) => {
      row = { ...row, ...updates };
    },
    sweep: () => service.sweep(tracked, new AbortController().signal),
  };
}

function receipt(
  status: "success" | "reverted",
  position: Hex = blockHash,
): Awaited<ReturnType<ReturnType<typeof swapChain>["receipt"]>> {
  return {
    type: "eip1559",
    status,
    blockHash: position,
    blockNumber: 3n,
    transactionHash: hash,
    transactionIndex: 0,
    to: address,
    from: address,
    contractAddress: null,
    cumulativeGasUsed: 1n,
    effectiveGasPrice: 1n,
    gasUsed: 1n,
    logs: [],
    logsBloom: "0x",
    matches: true,
    filled: status === "success",
    settledIn: undefined,
    settledOut: undefined,
  };
}

describe("swap settlement", () => {
  it("recovers the Sequencer Receipt after a lost response", async () => {
    const test = fixture();
    test.sequencer.forward.mockResolvedValue({ status: "unavailable" });
    await test.sweep();
    expect(test.sequencer.forward).toHaveBeenCalledWith(
      commands,
      test.read().id,
    );
    test.sequencer.find.mockResolvedValue({
      status: "accepted",
      seq: 2n,
      txHash: hash,
    });
    await test.sweep();
    expect(test.sequencer.forward).toHaveBeenCalledTimes(1);
    test.chain.receipt.mockResolvedValue(receipt("success"));
    await test.sweep();
    expect(test.read()).toMatchObject({ status: "confirmed", receiptSeq: 2n });
  });

  it("holds a changed chain hash until its canonical receipt can be tracked", async () => {
    const test = fixture();
    test.chain.chainHash.mockResolvedValue(hash);
    test.sequencer.forward.mockResolvedValue({
      status: "rejected",
      code: "FORWARD_REVERT",
    });
    await test.sweep();
    expect(test.sequencer.forward).not.toHaveBeenCalled();
    expect(test.chain.finalizedRequest).toHaveBeenCalledWith(commands[2], 1n);
    expect(test.read().status).toBe("submitted");
    test.chain.finalizedRequest.mockResolvedValue({
      status: "consumed",
      hash,
      blockHash,
    });
    test.chain.receipt.mockResolvedValue(receipt("success"));
    test.tracked.mockResolvedValueOnce(false);
    await test.sweep();
    expect(test.sequencer.forward).not.toHaveBeenCalled();
    expect(test.read().status).toBe("submitted");
    await test.sweep();
    expect(test.read()).toMatchObject({
      status: "confirmed",
      txHash: transferBytes(hash),
    });
  });

  it("holds an expired batch without resubmitting until its block is tracked", async () => {
    const test = fixture();
    const expiry = { status: "expired" as const, blockNumber: 4n, blockHash };
    test.chain.finalizedRequest.mockResolvedValue(expiry);
    test.tracked.mockResolvedValueOnce(false);
    await test.sweep();
    expect(test.tracked).toHaveBeenCalledWith(expiry);
    expect(test.store.update).not.toHaveBeenCalled();
    expect(test.sequencer.forward).not.toHaveBeenCalled();

    await test.sweep();
    expect(test.read()).toMatchObject({
      status: "failed",
      errorCode: "FORWARD_REQUEST_EXPIRED",
    });
  });

  it("settles a preflight rejection without waiting for expiry", async () => {
    const test = fixture();
    test.sequencer.forward.mockResolvedValue({
      status: "rejected",
      code: "FORWARD_REVERT",
    });
    await test.sweep();

    expect(test.read()).toMatchObject({
      status: "failed",
      errorCode: "FORWARD_REVERT",
    });
  });

  it("records a tracked revert immediately and checks successful execution effects", async () => {
    const test = fixture({
      txHash: transferBytes(hash),
      submittedTxHash: transferBytes(hash),
      receiptSeq: 2n,
      simulationError: "QuoteExpired",
    });
    test.chain.receipt.mockResolvedValue(receipt("reverted"));
    await test.sweep();
    expect(test.read()).toMatchObject({
      status: "failed",
      errorCode: "QuoteExpired",
      blockNumber: 3n,
    });
    test.chain.finalizedRequest.mockResolvedValue({
      status: "expired",
      blockNumber: 4n,
      blockHash: replacementBlock,
    });
    await test.sweep();
    expect(test.read()).toMatchObject({
      status: "failed",
      errorCode: "QuoteExpired",
    });

    test.replace({
      status: "submitted",
      blockNumber: null,
      blockHash: null,
      errorCode: null,
    });
    test.chain.receipt.mockResolvedValue(receipt("success", replacementBlock));
    await test.sweep();
    expect(test.read()).toMatchObject({
      status: "confirmed",
      blockHash: transferBytes(replacementBlock),
      receiptSeq: 2n,
      errorCode: null,
    });
  });

  it("matches all three signed operations in order only in the atomic batch entry point", () => {
    const payload = commands.map((item) => ({
      ...item,
      value: BigInt(item.value),
      gas: BigInt(item.gas),
    }));
    const data = encodeFunctionData({
      abi: ledgerForwarderAbi,
      functionName: "executeAll",
      args: [payload],
    });
    expect(matchesForwardCall(data, commands)).toBe(true);
    expect(matchesForwardCall(data, [...commands].reverse())).toBe(false);
    expect(matchesForwardCall(data, commands[0])).toBe(false);
  });
});
