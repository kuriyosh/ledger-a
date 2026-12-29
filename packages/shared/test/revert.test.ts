import { zeroAddress, zeroHash } from "viem";
import { expect, test, vi } from "vitest";
import { type Network, RpcFailure } from "../src/intent.ts";
import { preflight } from "../src/revert.ts";

const network: Network = {
  chainId: 1,
  relay: {
    gateway: zeroAddress,
    forwarder: zeroAddress,
    registry: zeroAddress,
    ledgerAccountImplementation: zeroAddress,
    salt: zeroHash,
    signers: {},
    tokens: [],
    exchangeExecutor: zeroAddress,
    exchangeRegistry: zeroAddress,
    mockUsdc: zeroAddress,
  },
};
const error = new RpcFailure({ code: 3, message: "revert", data: "0x1234" });
test("an unsafe-only revert cannot produce a signed rejection", async () => {
  const rpc = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce("0x");
  expect(await preflight(rpc, network, "0x12", 42, zeroHash)).toBe("defer");
  expect(rpc.mock.calls[1]).toEqual([
    "eth_call",
    rpc.mock.calls[0][1],
    { blockHash: zeroHash, requireCanonical: true },
  ]);
});
test("the exact revert must reproduce on the finalized branch", async () => {
  const rpc = vi
    .fn()
    .mockRejectedValueOnce(error)
    .mockRejectedValueOnce(
      new RpcFailure({ code: 3, message: "other", data: "0x3456" }),
    )
    .mockRejectedValue(error);
  expect(await preflight(rpc, network, "0x12", 42, zeroHash)).toBe("defer");
  expect(await preflight(rpc, network, "0x12", 42, zeroHash)).toBe(
    "EXECUTION_REVERTED",
  );
});
test("an RPC error without revert data is not proof", async () => {
  const rpc = vi
    .fn()
    .mockRejectedValue(new RpcFailure({ code: 3, message: "revert" }));
  expect(await preflight(rpc, network, "0x12", 42, zeroHash)).toBe("defer");
});
test("pending success does not require a finalized predecessor", async () => {
  const rpc = vi.fn().mockResolvedValue("0x");
  expect(await preflight(rpc, network, "0x12", 42, zeroHash)).toBe("ready");
  expect(rpc).toHaveBeenCalledTimes(1);
});
