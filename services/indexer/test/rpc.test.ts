import { zeroHash } from "viem";
import { expect, test, vi } from "vitest";
import { indexerRpc } from "../src/rpc.ts";

const hash = `0x${"a".repeat(64)}`;
const txHash = `0x${"b".repeat(64)}`;
const address = "0x1111111111111111111111111111111111111111";
const block = {
  number: "0x1",
  hash,
  parentHash: zeroHash,
  timestamp: "0xa",
  transactions: [
    {
      hash: txHash,
      blockNumber: "0x1",
      blockHash: hash,
      transactionIndex: "0x0",
      type: "0x2",
      from: address,
      to: address,
      value: "0x0",
      gas: "0x5208",
      input: "0x",
      nonce: "0x8",
    },
  ],
};
const receipt = {
  transactionHash: txHash,
  transactionIndex: "0x0",
  blockHash: hash,
  blockNumber: "0x1",
  gasUsed: "0x5208",
  status: "0x0",
  logs: [],
};
const reply = (result: unknown) =>
  Response.json({ jsonrpc: "2.0", id: 1, result });

function clients(...responses: Response[]) {
  const request = vi.fn<typeof fetch>();
  for (const item of responses) request.mockResolvedValueOnce(item);
  return indexerRpc("http://l2.invalid", request);
}

test("accepts a nonce-less OP deposit but not a nonce-less signed transaction", async () => {
  const tx = {
    ...block.transactions[0],
    type: "0x7e",
    nonce: undefined,
    mint: "0x2",
  };
  const read = (type: string) =>
    clients(
      reply({ ...block, transactions: [{ ...tx, type }] }),
      reply([receipt]),
    ).block(1n);
  await expect(read("0x7e")).resolves.toMatchObject({
    transactions: [{ type: 126, mint: 2n }],
  });
  await expect(read("0x2")).rejects.toThrow("inconsistent");
});

test("reads independent OP heads and rejects inconsistent finality", async () => {
  const heads = (safe: string, finalized: string) =>
    clients(
      reply({ ...block, number: safe }),
      reply({ ...block, number: finalized }),
    ).finality(4n);
  await expect(heads("0x3", "0x1")).resolves.toMatchObject({
    unsafe: 4n,
    safe: { number: 3n },
    finalized: { number: 1n },
  });
  await expect(heads("0x1", "0x2")).rejects.toThrow("inconsistent");
  await expect(heads("0x5", "0x1")).rejects.toThrow("inconsistent");
});

test("retains EIP-1559 nonce and receipt status from the matching block", async () => {
  const rpc = clients(reply(block), reply([receipt]));
  await expect(rpc.block(1n)).resolves.toMatchObject({
    hash,
    number: 1n,
    transactions: [
      { hash: txHash, type: 2, nonce: 8n, receipt: { status: 0 } },
    ],
  });
});

test("rejects receipts for another branch and incomplete log positions", async () => {
  const badReceipt = clients(
    reply(block),
    reply([{ ...receipt, blockHash: zeroHash }]),
  );
  await expect(badReceipt.block(1n)).rejects.toThrow("inconsistent data");
  const log = {
    blockNumber: "0x1",
    blockHash: hash,
    transactionHash: txHash,
    transactionIndex: "0x0",
    logIndex: "0x1",
    address,
    topics: [],
    data: "0x",
  };
  const incomplete = clients(
    reply(block),
    reply([{ ...receipt, logs: [log] }]),
  );
  await expect(incomplete.block(1n)).rejects.toThrow("inconsistent data");
});
