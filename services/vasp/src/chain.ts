import { blocklistAbi, kycRegistryAbi, ledgerTokenAbi } from "@ledgera/abis";
import { type Deployment, defineLedgerChain } from "@ledgera/config";
import {
  type Address,
  createPublicClient,
  encodeFunctionData,
  type Hex,
  http,
  type LocalAccount,
  zeroHash,
} from "viem";
import type { RegistryAction } from "./db/store.ts";
import { transferChain } from "./transfer-chain.ts";

export function registryChain(
  deployment: Deployment,
  rpcUrl: string,
  admin: LocalAccount,
  ownId: number,
) {
  const client = createPublicClient({
    chain: defineLedgerChain(deployment.chainId, rpcUrl),
    transport: http(rpcUrl, { retryCount: 0, timeout: 5000 }),
    cacheTime: 0,
  });
  const registry = deployment.contracts.kycRegistry;
  const reader = transferChain(client, deployment, ownId);
  const account = (address: Address, blockHash?: Hex) =>
    client.readContract({
      address: registry,
      abi: kycRegistryAbi,
      functionName: "getAccount",
      args: [address],
      ...(blockHash && { blockHash, requireCanonical: true }),
    });
  async function signAdmin(
    id: string,
    call: Parameters<typeof reader.sign>[2],
  ) {
    const head = await client.getBlock({ blockTag: "latest" });
    const prevChainHash = await reader.chainHash(admin.address, head.hash);
    return reader.sign(admin, id, call, undefined, {
      number: head.number,
      hash: head.hash,
      prevChainHash,
    });
  }
  return {
    signAdmin,
    client,
    account,
    reader,
    blocked(address: Address) {
      return client.readContract({
        address: deployment.contracts.blocklist,
        abi: blocklistAbi,
        functionName: "isBlocked",
        args: [address],
      });
    },
    async registrationIncluded(hash: Hex) {
      const receipt = await client.request({
        method: "eth_getTransactionReceipt",
        params: [hash],
      });
      if (receipt?.transactionHash !== hash || receipt.status !== "0x1")
        return false;
      const block = await client.request({
        method: "eth_getBlockByNumber",
        params: [receipt.blockNumber, false],
      });
      return block?.hash === receipt.blockHash;
    },
    async senderKind(address: Address, blockHash: Hex) {
      return (await account(address, blockHash)).kind;
    },
    vasp(id: number) {
      return client.readContract({
        address: registry,
        abi: kycRegistryAbi,
        functionName: "getVasp",
        args: [id],
      });
    },
    async build(
      action: RegistryAction,
      address: Address,
      validUntil: Date,
      id: string,
    ) {
      if (action !== "register") {
        const final = await client.getBlock({ blockTag: "finalized" });
        if (
          (await account(address, final.hash)).status ===
          (action === "suspend" ? 2 : 1)
        )
          return;
      }
      const data =
        action === "register"
          ? encodeFunctionData({
              abi: kycRegistryAbi,
              functionName: "registerLedgerAccount",
              args: [
                address,
                1,
                BigInt(Math.floor(validUntil.getTime() / 1000)),
              ],
            })
          : action === "suspend"
            ? encodeFunctionData({
                abi: kycRegistryAbi,
                functionName: "suspendAccount",
                args: [address, zeroHash],
              })
            : encodeFunctionData({
                abi: kycRegistryAbi,
                functionName: "reinstateAccount",
                args: [address],
              });
      const { request } = await signAdmin(id, {
        to: registry,
        data,
        gas: 400000n,
      });
      return { payload: request };
    },
    async balances(address: Address, at?: Hex) {
      const blockHash =
        at ?? (await client.getBlock({ blockTag: "finalized" })).hash;
      const read = (token: Address) =>
        client.readContract({
          address: token,
          abi: ledgerTokenAbi,
          functionName: "balanceOf",
          blockHash,
          requireCanonical: true,
          args: [address],
        });
      const [jpy, usd, usdc] = await Promise.all([
        read(deployment.contracts.JPYLA),
        read(deployment.contracts.USDLA),
        read(deployment.contracts.mockUsdc),
      ]);
      return {
        JPYLA: jpy.toString(),
        USDLA: usd.toString(),
        mockUsdc: usdc.toString(),
      };
    },
  };
}
