import {
  encodeFunctionData,
  type Hex,
  parseAbi,
  serializeTransaction,
  type TransactionSerializableEIP1559,
} from "viem";

const oracle = "0x420000000000000000000000000000000000000F";
const abi = parseAbi(["function getL1Fee(bytes) view returns (uint256)"]);

// op-reth enforces --txpool.minimal-protocol-fee even on a low-fee development chain.
export const minProtocolFee = 7n;
export function feeCap(price: bigint) {
  return 2n * (price < minProtocolFee ? minProtocolFee : price) + 1n;
}

export async function dataFee(
  rpc: <T>(method: string, ...params: unknown[]) => Promise<T>,
  tx: TransactionSerializableEIP1559,
  at: "latest" | { blockHash: Hex; requireCanonical: true } = "latest",
) {
  // The oracle adds the signature overhead itself.
  const raw = serializeTransaction({
    ...tx,
    r: undefined,
    s: undefined,
    v: undefined,
    yParity: undefined,
  });
  const data = encodeFunctionData({
    abi,
    functionName: "getL1Fee",
    args: [raw],
  });
  return BigInt(await rpc<Hex>("eth_call", { to: oracle, data }, at));
}
