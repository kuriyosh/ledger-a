import { decodeErrorResult, type Hex, toHex } from "viem";
import {
  currencyRegistryAbi,
  exchangeExecutorAbi,
  exchangeRegistryAbi,
  kycRegistryAbi,
  ledgerAccountAbi,
  ledgerForwarderAbi,
  ledgerTokenAbi,
  mockUsdcAbi,
} from "../../abis/src/index.ts";
import {
  type intentRpc,
  type Network,
  type RejectionCode,
  RpcFailure,
} from "./intent.ts";

function reason(data?: Hex): RejectionCode {
  if (data)
    try {
      const { errorName } = decodeErrorResult({
        abi: [
          ...ledgerTokenAbi,
          ...kycRegistryAbi,
          ...exchangeExecutorAbi,
          ...exchangeRegistryAbi,
          ...currencyRegistryAbi,
          ...mockUsdcAbi,
          ...ledgerForwarderAbi,
          ...ledgerAccountAbi,
        ],
        data,
      });
      switch (errorName) {
        case "ERC20InsufficientBalance":
          return "INSUFFICIENT_BALANCE";
        case "InsufficientUnfrozenBalance":
          return "INSUFFICIENT_AVAILABLE_BALANCE";
        case "AccountFrozen":
          return "ACCOUNT_FROZEN";
        case "AccountNotEligible":
        case "SignerNotAllowed":
          return "ACCOUNT_NOT_ELIGIBLE";
        case "Unavailable":
          return "SWAP_UNAVAILABLE";
        case "LimitExceeded":
          return "QUOTE_CHANGED";
        case "ERC20InsufficientAllowance":
          return "INSUFFICIENT_ALLOWANCE";
        case "InvalidChainHash":
          return "INVALID_CHAIN_HASH";
      }
    } catch {}
  return "EXECUTION_REVERTED";
}

export async function simulateRelay(
  rpc: ReturnType<typeof intentRpc>,
  { relay }: Network,
  input: Hex,
  gas: number,
  block: "pending" | Hex,
) {
  try {
    await rpc(
      "eth_call",
      {
        from: relay.gateway,
        to: relay.forwarder,
        gas: toHex(gas),
        value: "0x0",
        data: input,
      },
      block === "pending"
        ? block
        : { blockHash: block, requireCanonical: true },
    );
  } catch (error) {
    if (!(error instanceof RpcFailure && error.code === 3)) throw error;
    return { code: reason(error.data), data: error.data };
  }
}

export async function preflight(
  rpc: ReturnType<typeof intentRpc>,
  network: Network,
  input: Hex,
  gas: number,
  anchor?: Hex,
) {
  const pending = await simulateRelay(rpc, network, input, gas, "pending");
  if (!pending) return "ready";
  if (anchor) {
    const final = await simulateRelay(rpc, network, input, gas, anchor);
    if (
      !final ||
      !pending.data ||
      pending.data === "0x" ||
      pending.data !== final.data
    )
      return "defer";
  }
  return pending.code;
}
