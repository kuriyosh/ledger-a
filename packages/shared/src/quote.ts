import {
  type Address,
  type ContractFunctionArgs,
  encodeAbiParameters,
  getAbiItem,
  keccak256,
} from "viem";
import { exchangeExecutorAbi } from "../../abis/src/index.ts";

export type Order = ContractFunctionArgs<
  typeof exchangeExecutorAbi,
  "nonpayable",
  "exchange"
>[0];
export function hashOrder(
  domain: { chainId: number; verifyingContract: Address },
  order: Order,
) {
  const tuple = getAbiItem({ abi: exchangeExecutorAbi, name: "hashOrder" })
    .inputs[0];
  return keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, tuple],
      [BigInt(domain.chainId), domain.verifyingContract, order],
    ),
  );
}
