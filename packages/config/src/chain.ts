import { defineChain } from "viem";

export function defineLedgerChain(chainId: number, rpcUrl: string) {
  return defineChain({
    id: chainId,
    name: "ledgerA Raft",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    testnet: true,
  });
}
