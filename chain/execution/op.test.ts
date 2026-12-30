import { pad, zeroAddress, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { expect, test, vi } from "vitest";
import { feeCap } from "../../packages/shared/src/op-fee.ts";
import { intrinsicGas, OpUnavailable, openOp } from "./op.ts";
import type { Admission } from "./sequencer.ts";

test("applies both the calldata floor and the access list charge", () => {
  expect(intrinsicGas("0x0001")).toBe(21050n);
  expect(
    intrinsicGas("0x0001", [{ address: zeroAddress, storageKeys: [zeroHash] }]),
  ).toBe(25320n);
  expect(feeCap(0n)).toBeGreaterThanOrEqual(7n);
});

test("settlement requires a matching canonical receipt and preserves reverts", async () => {
  const signer = privateKeyToAccount(pad("0x01"));
  const hash = pad("0x02");
  const receipt = {
    transactionHash: hash,
    blockNumber: "0x2",
    blockHash: pad("0x03"),
    status: "0x0",
  };
  let canonical = receipt.blockHash;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { method, params } = JSON.parse(String(init.body));
    const ok = (result: unknown) => Response.json({ id: 1, result });
    switch (method) {
      case "eth_chainId":
        return ok("0x1");
      case "eth_call":
        return ok(pad(signer.address));
      case "eth_getTransactionReceipt":
        return ok(receipt);
      case "eth_getBlockByNumber":
        if (params[0] === "0x0") return ok({ hash: zeroHash });
        if (params[0] === "finalized") return ok({ number: "0x1" });
        return ok({ hash: canonical, number: "0x2" });
      default:
        throw Error(method);
    }
  });
  try {
    const op = await openOp(
      {
        url: "http://local",
        genesis: zeroHash,
        receiptLog: zeroAddress,
        start: 1,
      },
      1,
      zeroAddress,
      signer,
    );
    expect(await op.wait(hash, 0, "latest")).toEqual(receipt);
    expect(await op.wait(hash, 0, "finalized")).toBeNull();
    expect(await op.wait(zeroHash, 0, "latest")).toBeNull();
    canonical = zeroHash;
    expect(await op.wait(hash, 0, "latest")).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

test("the OP queue retains the same raw transaction through a pool refusal and an RPC outage", async () => {
  const signer = privateKeyToAccount(pad("0x01"));
  const tx: Admission = {
    seq: 1,
    signature: zeroHash,
    sender: zeroAddress,
    raw: "0x02",
    receivedAtMs: 1,
    prevHash: zeroHash,
    entryHash: zeroHash,
    txHash: zeroHash,
  };
  const submitted: string[] = [];
  let online = true;
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    if (!online) throw new Error("offline");
    const { method, params } = JSON.parse(String(init.body));
    const ok = (result: unknown) => Response.json({ id: 1, result });
    switch (method) {
      case "eth_chainId":
        return ok("0x1");
      case "eth_getBlockByNumber":
        return ok({ hash: zeroHash });
      case "eth_call":
        return ok(pad(signer.address));
      case "eth_getTransactionReceipt":
        return ok(null);
      case "eth_sendRawTransaction":
        submitted.push(params[0]);
        if (submitted.length === 1)
          return Response.json({
            id: 1,
            error: { code: -32000, message: "pool full" },
          });
        return ok(tx.txHash);
      default:
        throw Error(method);
    }
  });
  vi.stubGlobal("fetch", fetch);
  vi.useFakeTimers({ toFake: ["Date"] });
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const op = await openOp(
      {
        url: "http://local",
        genesis: zeroHash,
        receiptLog: zeroAddress,
        start: 1,
      },
      1,
      zeroAddress,
      signer,
    );
    const pump = () => op.pump([tx], new Map());
    expect(await pump()).toBe(0);
    expect(op.blocked()).toMatchObject({ seq: 1, reason: "pool full" });
    online = false;
    await expect(pump()).rejects.toBeInstanceOf(OpUnavailable);
    online = true;
    vi.advanceTimersByTime(3001);
    expect(await pump()).toBe(0);
    expect(op.blocked()).toBeUndefined();
    expect(submitted).toEqual([tx.raw, tx.raw]);
  } finally {
    warning.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
