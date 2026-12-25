import { kycRegistryAbi, ledgerTokenAbi } from "@ledgera/abis";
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
  return {
    client,
    account,
    reader,
    async blocked(address: Address) {
      return (await account(address)).status === 3;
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
      if (
        action !== "register" &&
        (await account(address)).status === (action === "suspend" ? 2 : 1)
      )
        return;
      const data =
        action === "register"
          ? encodeFunctionData({
              abi: kycRegistryAbi,
              functionName: "registerAccount",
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
      const { request } = await reader.sign(admin, id, {
        to: registry,
        data,
        gas: 400000n,
      });
      return { payload: request };
    },
    async balances(address: Address) {
      const read = (token: Address) =>
        client.readContract({
          address: token,
          abi: ledgerTokenAbi,
          functionName: "balanceOf",
          args: [address],
        });
      const [jpy, usd, usdc] = await Promise.all([
        read(deployment.contracts.tJPY),
        read(deployment.contracts.tUSD),
        read(deployment.contracts.mockUsdc),
      ]);
      return {
        tJPY: jpy.toString(),
        tUSD: usd.toString(),
        mockUsdc: usdc.toString(),
      };
    },
  };
}
