import { kycRegistryAbi, ledgerTokenAbi } from "@ledgera/abis";
import type { Deployment } from "@ledgera/config";
import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";

import { and, desc, eq, inArray } from "drizzle-orm";
import { type Address, bytesToHex } from "viem";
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
  treasuries: Record<Vasp, { address: Address; url: string; key: string }>,
) {
  const { kycRegistry, tJPY } = deployment.contracts;
  const registry = { address: kycRegistry, abi: kycRegistryAbi } as const;
  const token = { address: tJPY, abi: ledgerTokenAbi } as const;
  const account = (address: Address) =>
    chain.client.readContract({
      ...registry,
      functionName: "getAccount",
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
  async function send(vasp: Vasp, operation: object) {
    const peer = treasuries[vasp];
    const response = await fetch(new URL("/internal/treasury", peer.url), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${peer.key}`,
      },
      body: JSON.stringify(operation),
      signal: AbortSignal.timeout(18000),
    });
    const result = await response.json();
    if (!response.ok)
      throw new ServiceError(
        result.error?.code ?? "TREASURY_UNAVAILABLE",
        result.error?.message ?? "自己勘定の処理結果を確認できません。",
        response.status === 422 ? 422 : response.status === 409 ? 409 : 503,
      );
    return result;
  }
  async function issue(key: string, vasp: Vasp, amount: bigint) {
    const to = treasuries[vasp].address;
    const input = { token: "tJPY", to, amount } as const;
    const previous = await transactions.resume(key, input);
    if (previous) return previous;
    if ((await account(to)).status === 0)
      await send(vasp, { action: "register", requestId: key });
    const owner = await account(to);
    if (
      owner.kind !== 2 ||
      owner.vaspId !== deployment.vasps[vasp] ||
      !(await chain.client.readContract({
        ...registry,
        functionName: "isActive",
        args: [to],
      }))
    )
      throw new ServiceError(
        "TREASURY_UNAVAILABLE",
        "VASP の自己勘定が有効ではありません。",
        409,
      );
    return transactions.submit(key, input, () => chain.mint(input));
  }
  return {
    async issuerOverview() {
      const a = treasuries.a.address,
        b = treasuries.b.address;
      const aRecipient = Buffer.from(a.slice(2), "hex"),
        bRecipient = Buffer.from(b.slice(2), "hex");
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
                  vasp: row.recipient.equals(aRecipient) ? "a" : "b",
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
      withIssuer(() => issue(key, vasp, amount)),
    deposit: (key: string, vasp: Vasp, to: Address, amount: bigint) =>
      exclusive(database, `deposit:${vasp}`, () =>
        send(vasp, {
          action: "deposit",
          requestId: key,
          to,
          amount: String(amount),
        }),
      ),
    mint: (key: string, input: MintInput) =>
      withIssuer(async () => {
        if (input.token === "tUSD")
          return transactions.submit(key, input, () => chain.mint(input));
        throw new ServiceError(
          "USE_TREASURY",
          "tJPY は VASP の自己勘定へ発行してから入金してください。",
          400,
        );
      }),
  };
}
