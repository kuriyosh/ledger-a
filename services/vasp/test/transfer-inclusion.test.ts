import { type Hex, zeroHash } from "viem";
import { expect, test, vi } from "vitest";
import {
  type Transfer,
  type TransferStore,
  transferBytes,
} from "../src/db/transfers.ts";
import type { sequencerRelay } from "../src/sequencer-relay.ts";
import type { transferChain } from "../src/transfer-chain.ts";
import { transferService } from "../src/transfers.ts";

const alternative: Hex = `0x${"e".repeat(64)}`;
const blockHash: Hex = `0x${"a".repeat(64)}`;
const token = "0x1111111111111111111111111111111111111111";
const sender = "0x2222222222222222222222222222222222222222";
const receiver = "0x3333333333333333333333333333333333333333";
const included = {
  matches: true,
  executed: true,
  status: "success",
  transactionHash: zeroHash as Hex,
  transactionIndex: 3,
  gasUsed: 74000n,
  effectiveGasPrice: 1n,
  logIndex: 7,
  blockNumber: 8n,
  blockHash,
};
function fixture() {
  const row: Transfer = {
    id: "transfer",
    status: "submitted",
    direction: "out",
    customerId: "fixture",
    token: transferBytes(token),
    beneficiaryName: null,
    txHash: transferBytes(zeroHash),
    submittedTxHash: transferBytes(zeroHash),
    receiptSeq: 1n,
    firstReceiptSeq: 1n,
    counterpartyVaspId: 1,
    refId: null,
    revision: 0,
    simulationError: null,
    errorCode: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    forwardRequest: {
      from: sender,
      to: token,
      value: "0",
      gas: "200000",
      deadline: 1_800_000_000,
      requestId: "0x00000000000000000000000000000001" as const,
      prevChainHash:
        "0x0000000000000000000000000000000000000000000000000000000000000000" as const,
      signature: "0x01",
      data: "0x02",
    },
    forwardFirstBlock: 3n,
    amount: 14n,
    counterpartyAddress: transferBytes(receiver),
    blockNumber: null,
    blockHash: null,
    logIndex: null,
  };
  const update = vi.fn(async (_row: Transfer, update: Partial<Transfer>) =>
    Object.assign(row, update),
  );
  const settled = {
    create: vi.fn(),
    update,
    pending: async () => [row],
    prune: vi.fn(),
    recoveries: async () => [],
    trackedTip: vi.fn(async () => ({ number: 8n, hash: blockHash })),
    trackedBlock: vi.fn(async (number: bigint) =>
      number === 8n ? { number, hash: blockHash } : undefined,
    ),
  };
  type Execution = Omit<typeof included, "logIndex"> & { logIndex?: number };
  const execution = vi.fn<(hash: Hex) => Promise<Execution | undefined>>(
    async () => included,
  );
  const finalizedRequest =
    vi.fn<ReturnType<typeof transferChain>["finalizedRequest"]>();
  const chain = {
    startBlock: 3n,
    block: vi.fn(
      async (_input: { blockTag: "latest" } | { blockNumber: bigint }) => ({
        number: 8n,
        hash: blockHash,
      }),
    ),
    execution,
    finalizedRequest,
  };
  const service = (controller: AbortController) =>
    transferService(
      settled as unknown as TransferStore,
      chain as unknown as ReturnType<typeof transferChain>,
      {} as ReturnType<typeof sequencerRelay>,
      {
        advance: vi.fn(),
        approvalExpiry: vi.fn(),
        begin: vi.fn(),
        report: vi.fn(),
      },
      async (_name, run) => {
        try {
          await run();
        } finally {
          controller.abort();
        }
      },
    );
  return {
    chain,
    update,
    settled,
    execution,
    finalizedRequest,
    create: service(new AbortController()).create,
    sweep() {
      const controller = new AbortController();
      return service(controller).poll(controller.signal);
    },
  };
}

test("blocks a new payment if a longer chain replaced the tracked tip", async () => {
  const payment = fixture();
  payment.chain.block
    .mockResolvedValueOnce({ number: 9n, hash: zeroHash })
    .mockResolvedValueOnce({ number: 8n, hash: alternative });
  await expect(
    payment.create("fixture", {
      requestId: "request",
      to: receiver,
      symbol: "JPYLA",
      amount: 1n,
    }),
  ).rejects.toMatchObject({ code: "SETTLEMENT_HISTORY_CONFLICT", status: 503 });
  expect(payment.settled.create).not.toHaveBeenCalled();
});

test("does not settle a later receipt when the tip changes after scanning", async () => {
  const payment = fixture();
  payment.chain.block
    .mockResolvedValueOnce({ number: 8n, hash: blockHash })
    .mockImplementation(async (input) =>
      "blockNumber" in input && input.blockNumber === 8n
        ? { number: 8n, hash: alternative }
        : { number: 9n, hash: zeroHash },
    );
  payment.execution.mockResolvedValue({
    ...included,
    blockNumber: 9n,
    blockHash: zeroHash,
  });
  await payment.sweep();
  expect(payment.execution).toHaveBeenCalled();
  expect(payment.update).not.toHaveBeenCalled();
});

test("holds a receipt until the scan covers its block", async () => {
  const payment = fixture();
  const next = { number: 9n, hash: alternative };
  payment.chain.block
    .mockResolvedValueOnce({ number: 8n, hash: blockHash })
    .mockImplementation(async (input) =>
      "blockNumber" in input && input.blockNumber === 8n
        ? { number: 8n, hash: blockHash }
        : next,
    );
  payment.execution.mockResolvedValue({
    ...included,
    blockNumber: next.number,
    blockHash: next.hash,
  });
  await payment.sweep();
  expect(payment.execution).toHaveBeenCalled();
  expect(payment.update).not.toHaveBeenCalled();

  payment.settled.trackedTip.mockResolvedValue(next);
  payment.settled.trackedBlock.mockResolvedValue(next);
  await payment.sweep();
  expect(payment.update).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ status: "confirmed", blockNumber: next.number }),
    expect.anything(),
  );
});

test("accepts a canonical receipt below the pruned scan tip", async () => {
  const payment = fixture();
  payment.execution.mockResolvedValue({
    ...included,
    blockNumber: 7n,
    blockHash: alternative,
  });
  payment.chain.block.mockImplementation(async (input) =>
    "blockNumber" in input && input.blockNumber === 7n
      ? { number: 7n, hash: alternative }
      : { number: 8n, hash: blockHash },
  );
  await payment.sweep();
  expect(payment.update).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ status: "confirmed", blockNumber: 7n }),
    expect.anything(),
  );
});

test("does not expire a transfer on a fork after scanning", async () => {
  const payment = fixture();
  payment.execution.mockResolvedValue(undefined);
  payment.chain.block
    .mockResolvedValueOnce({ number: 8n, hash: blockHash })
    .mockResolvedValue({ number: 8n, hash: alternative });
  payment.finalizedRequest.mockResolvedValue({
    status: "expired",
    blockNumber: 8n,
    blockHash: alternative,
  });
  await payment.sweep();
  expect(payment.finalizedRequest).toHaveBeenCalled();
  expect(payment.update).not.toHaveBeenCalled();

  payment.chain.block.mockResolvedValue({ number: 8n, hash: blockHash });
  payment.finalizedRequest.mockResolvedValue({
    status: "expired",
    blockNumber: 8n,
    blockHash,
  });
  await payment.sweep();
  expect(payment.update).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      status: "failed",
      errorCode: "FORWARD_REQUEST_EXPIRED",
    }),
  );
});

test("settles on the sequencer head without L1 finality", async () => {
  const payment = fixture();
  await payment.sweep();
  expect(payment.chain.block).toHaveBeenCalledWith({ blockTag: "latest" });
  expect(payment.chain.block).not.toHaveBeenCalledWith({
    blockTag: "finalized",
  });
  expect(payment.update).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      status: "confirmed",
      blockHash: transferBytes(blockHash),
    }),
    expect.anything(),
  );
});

test("requires a tracked block and a Transfer event before confirming an executed request", async () => {
  const outside = fixture();
  outside.settled.trackedBlock.mockResolvedValue({
    number: 8n,
    hash: alternative,
  });
  await outside.sweep();
  expect(outside.update).not.toHaveBeenCalled();
  const absent = fixture();
  absent.execution.mockResolvedValue({ ...included, logIndex: undefined });
  await absent.sweep();
  expect(absent.update).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      status: "failed",
      errorCode: "TRANSFER_EFFECT_MISSING",
    }),
    expect.objectContaining({ status: "success", gasUsed: 74000n }),
  );
});

test("fails immediately on a tracked revert without waiting for the deadline", async () => {
  const reverted = fixture();
  reverted.execution.mockResolvedValue({
    ...included,
    status: "reverted",
    executed: false,
  });
  await reverted.sweep();
  expect(reverted.finalizedRequest).not.toHaveBeenCalled();
  expect(reverted.update).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      status: "failed",
      blockNumber: 8n,
      errorCode: "REVERTED",
    }),
    expect.objectContaining({ status: "reverted", effectiveGasPrice: 1n }),
  );
});

test("takes the actual transaction from a canonical chain update with matching calldata", async () => {
  const consumed = fixture();
  consumed.execution.mockImplementation(async (hash) =>
    hash === zeroHash
      ? { ...included, matches: false, executed: false }
      : { ...included, matches: true, transactionHash: alternative },
  );
  consumed.finalizedRequest.mockResolvedValue({
    status: "consumed",
    hash: alternative,
    blockHash,
  });
  await consumed.sweep();
  await consumed.sweep();
  expect(consumed.update).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      status: "confirmed",
      txHash: transferBytes(alternative),
      logIndex: 7,
    }),
    expect.objectContaining({ status: "success", transactionIndex: 3 }),
  );
});
