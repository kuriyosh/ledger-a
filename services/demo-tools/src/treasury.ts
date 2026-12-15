import {
  kycRegistryAbi,
  ledgerForwarderAbi,
  ledgerTokenAbi,
} from "@ledgera/abis";
import type { Deployment } from "@ledgera/config";
import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import { signForwardRequest } from "@ledgera/shared/forward-request";
import { and, desc, eq, inArray } from "drizzle-orm";
import {
  type Address,
  bytesToHex,
  encodeFunctionData,
  type LocalAccount,
} from "viem";
import { z } from "zod";
import { mintRequests } from "./db/schema.ts";
import {
  exclusive,
  type MintInput,
  type mintChain,
  type mintService,
  tokenAmount,
  tokenRecipient,
} from "./mint.ts";

export const vaspParam = z.enum(["a", "b"]);
type Vasp = z.output<typeof vaspParam>;
export const issueInput = z.strictObject({ amount: tokenAmount });
export const depositCustomerInput = issueInput.extend({ to: tokenRecipient });

export function treasuryService(
  database: Awaited<ReturnType<typeof openDatabase>>,
  deployment: Deployment,
  chain: ReturnType<typeof mintChain>,
  transactions: ReturnType<typeof mintService>,
  issuer: Address,
  treasuries: Record<Vasp, LocalAccount>,
  admins: { a: LocalAccount; b?: LocalAccount },
) {
  const { kycRegistry, ledgerForwarder, tJPY } = deployment.contracts;
  const registry = { address: kycRegistry, abi: kycRegistryAbi } as const;
  const token = { address: tJPY, abi: ledgerTokenAbi } as const;
  const account = (address: Address) =>
    chain.client.readContract({
      ...registry,
      functionName: "getAccount",
      args: [address],
    });
  const active = (address: Address) =>
    chain.client.readContract({
      ...registry,
      functionName: "isActive",
      args: [address],
    });
  const balance = (address: Address, blockNumber?: bigint) =>
    chain.client.readContract({
      ...token,
      functionName: "balanceOf",
      args: [address],
      blockNumber,
    });
  const withIssuer = <T>(operate: () => Promise<T>) =>
    exclusive(database, "issuer", operate);

  async function requireTreasury(vasp: Vasp) {
    const address = treasuries[vasp].address;
    const entry = await account(address);
    if (
      entry.kind !== 2 ||
      entry.vaspId !== deployment.vasps[vasp] ||
      !(await active(address))
    )
      throw new ServiceError(
        "TREASURY_UNAVAILABLE",
        "VASP の自己勘定が有効ではありません。",
        409,
      );
  }

  async function issue(key: string, vasp: Vasp, amount: bigint) {
    const to = treasuries[vasp].address;
    const input = { token: "tJPY", to, amount } as const;
    const previous = await transactions.resume(key, input);
    if (previous) return previous;
    const admin = admins[vasp];
    if (admin && (await account(to)).status === 0) {
      await transactions.submit(
        `treasury-registration:${key}`,
        { token: null, to, amount: null },
        () =>
          chain.build(
            kycRegistry,
            encodeFunctionData({
              abi: kycRegistryAbi,
              functionName: "registerAccount",
              args: [to, 2, 0n],
            }),
            admin,
          ),
      );
    }
    return transactions.submit(key, input, async () => {
      await requireTreasury(vasp);
      return chain.mint(input);
    });
  }

  function distribute(key: string, vasp: Vasp, to: Address, amount: bigint) {
    return transactions.submit(key, { token: "tJPY", to, amount }, async () => {
      const treasury = treasuries[vasp];
      await requireTreasury(vasp);
      const entry = await account(to);
      if (
        entry.kind !== 1 ||
        entry.vaspId !== deployment.vasps[vasp] ||
        !(await active(to))
      )
        throw new ServiceError(
          "DEPOSIT_CUSTOMER_NOT_ELIGIBLE",
          "自社の有効な顧客に入金できます。",
          409,
        );
      if ((await balance(treasury.address)) < amount)
        throw new ServiceError(
          "TREASURY_BALANCE_TOO_LOW",
          "自己勘定の tJPY が不足しています。",
          409,
        );

      const nonce = await chain.client.readContract({
        address: ledgerForwarder,
        abi: ledgerForwarderAbi,
        functionName: "nonces",
        args: [treasury.address],
      });
      const request = {
        from: treasury.address,
        to: tJPY,
        value: 0n,
        gas: 160_000n,
        deadline: Math.floor(Date.now() / 1_000) + 300,
        nonce,
        data: encodeFunctionData({
          abi: ledgerTokenAbi,
          functionName: "transfer",
          args: [to, amount],
        }),
      };
      const signature = await signForwardRequest(
        treasury,
        {
          chainId: deployment.chainId,
          verifyingContract: ledgerForwarder,
        },
        request,
      );
      return chain.build(
        ledgerForwarder,
        encodeFunctionData({
          abi: ledgerForwarderAbi,
          functionName: "execute",
          args: [{ ...request, signature }],
        }),
      );
    });
  }

  return {
    async issuerOverview() {
      const a = treasuries.a.address;
      const b = treasuries.b.address;
      const aRecipient = Buffer.from(a.slice(2), "hex");
      const bRecipient = Buffer.from(b.slice(2), "hex");
      const blockNumber = await chain.latest();
      const [totalSupply, aBalance, bBalance, issues] = await Promise.all([
        chain.client.readContract({
          ...token,
          functionName: "totalSupply",
          blockNumber,
        }),
        balance(a, blockNumber),
        balance(b, blockNumber),
        database.db
          .select({
            recipient: mintRequests.recipient,
            amount: mintRequests.amount,
            status: mintRequests.status,
            txHash: mintRequests.txHash,
            blockHash: mintRequests.blockHash,
          })
          .from(mintRequests)
          .where(
            and(
              eq(mintRequests.token, "tJPY"),
              inArray(mintRequests.recipient, [aRecipient, bRecipient]),
            ),
          )
          .orderBy(
            desc(mintRequests.firstBlock),
            desc(mintRequests.nonce),
            desc(mintRequests.txHash),
          )
          .limit(20),
      ]);
      return {
        issuer,
        token: tJPY,
        blockNumber: blockNumber.toString(),
        totalSupply: totalSupply.toString(),
        treasuries: {
          a: { address: a, balance: aBalance.toString() },
          b: { address: b, balance: bBalance.toString() },
        },
        issues: issues.flatMap((row) =>
          row.amount === null
            ? []
            : [
                {
                  vasp: row.recipient.equals(aRecipient)
                    ? ("a" as const)
                    : ("b" as const),
                  amount: row.amount.toString(),
                  status: row.status,
                  txHash: bytesToHex(row.txHash),
                  included: row.blockHash !== null,
                },
              ],
        ),
      };
    },
    async status(vasp: Vasp) {
      const address = treasuries[vasp].address;
      return { issuer, address, balance: (await balance(address)).toString() };
    },
    issue: (key: string, vasp: Vasp, amount: bigint) =>
      withIssuer(() => issue(`api:issue:${vasp}:${key}`, vasp, amount)),
    deposit: (key: string, vasp: Vasp, to: Address, amount: bigint) =>
      withIssuer(() =>
        distribute(`api:deposit:${vasp}:${key}`, vasp, to, amount),
      ),
    mint: (key: string, input: MintInput) =>
      withIssuer(async () => {
        if (input.token === "tUSD")
          return transactions.submit(key, input, () => chain.mint(input));
        const previous = await transactions.resume(key, input);
        if (previous) return previous;
        throw new ServiceError(
          "USE_TREASURY",
          "tJPY は VASP の自己勘定へ発行してから入金してください。",
          400,
        );
      }),
    seed: (key: string, vasp: Vasp, input: MintInput) =>
      withIssuer(async () => {
        if (input.token === "tUSD")
          return transactions.submit(key, input, () => chain.mint(input));
        const previous = await transactions.resume(key, input);
        if (previous) return previous;
        await issue(`${key}:issue`, vasp, input.amount);
        return distribute(`${key}:deposit`, vasp, input.to, input.amount);
      }),
  };
}
