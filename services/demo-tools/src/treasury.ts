import { kycRegistryAbi, ledgerTokenAbi } from "@ledgera/abis";
import type { Deployment } from "@ledgera/config";
import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";

import { and, desc, eq, inArray, sum } from "drizzle-orm";
import { type Address, bytesToHex } from "viem";
import { z } from "zod";
import { mintRequests } from "./db/schema.ts";
import {
  exclusive,
  type MintInput,
  type mintChain,
  mintInput,
  type mintService,
  tokenAmount,
  tokenRecipient,
} from "./mint.ts";

export const vaspParam = z.enum(["a", "b"]);
type Vasp = z.output<typeof vaspParam>;
export const treasuryToken = mintInput.shape.token.default("JPYLA");
export const issueInput = z.strictObject({
  token: treasuryToken,
  amount: tokenAmount,
});
export const depositCustomerInput = issueInput.extend({ to: tokenRecipient });
export function treasuryService(
  database: Awaited<ReturnType<typeof openDatabase>>,
  deployment: Deployment,
  chain: ReturnType<typeof mintChain>,
  transactions: ReturnType<typeof mintService>,
  issuer: Address,
  treasuries: Record<Vasp, { address: Address; url: string; key: string }>,
) {
  const { contracts } = deployment;
  const registry = {
    address: contracts.kycRegistry,
    abi: kycRegistryAbi,
  } as const;
  const account = (address: Address) =>
    chain.client.readContract({
      ...registry,
      functionName: "getAccount",
      args: [address],
    });
  const balance = (
    token: MintInput["token"],
    address: Address,
    blockNumber: bigint,
  ) =>
    chain.client.readContract({
      address: contracts[token],
      abi: ledgerTokenAbi,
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
  async function issue(
    key: string,
    vasp: Vasp,
    { token, amount }: z.output<typeof issueInput>,
  ) {
    const to = treasuries[vasp].address;
    const input = { token, to, amount };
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
    async issuerOverview(token: MintInput["token"]) {
      const a = treasuries.a.address,
        b = treasuries.b.address;
      const aRecipient = Buffer.from(a.slice(2), "hex"),
        bRecipient = Buffer.from(b.slice(2), "hex");
      const treasuryIssues = and(
        eq(mintRequests.token, token),
        inArray(mintRequests.recipient, [aRecipient, bRecipient]),
      );
      const blockNumber = await chain.finalized();
      const [supply, aBalance, bBalance, totals, issues] = await Promise.all([
        chain.client.readContract({
          address: contracts[token],
          abi: ledgerTokenAbi,
          functionName: "totalSupply",
          blockNumber,
        }),
        balance(token, a, blockNumber),
        balance(token, b, blockNumber),
        database.db
          .select({
            recipient: mintRequests.recipient,
            minted: sum(mintRequests.amount),
          })
          .from(mintRequests)
          .where(and(treasuryIssues, eq(mintRequests.status, "confirmed")))
          .groupBy(mintRequests.recipient),
        database.db
          .select({
            recipient: mintRequests.recipient,
            amount: mintRequests.amount,
            status: mintRequests.status,
            txHash: mintRequests.txHash,
            blockHash: mintRequests.blockHash,
          })
          .from(mintRequests)
          .where(treasuryIssues)
          .orderBy(
            desc(mintRequests.firstBlock),
            desc(mintRequests.nonce),
            desc(mintRequests.txHash),
          )
          .limit(20),
      ]);
      const minted = (recipient: Buffer) =>
        totals.find((row) => row.recipient.equals(recipient))?.minted ?? "0";
      return {
        issuer,
        token: contracts[token],
        blockNumber: blockNumber.toString(),
        totalSupply: supply.toString(),
        treasuries: {
          a: {
            address: a,
            minted: minted(aRecipient),
            balance: aBalance.toString(),
          },
          b: {
            address: b,
            minted: minted(bRecipient),
            balance: bBalance.toString(),
          },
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
      const blockNumber = await chain.finalized();
      const [jpy, usd] = await Promise.all([
        balance("JPYLA", address, blockNumber),
        balance("USDLA", address, blockNumber),
      ]);
      const balances = { JPYLA: jpy.toString(), USDLA: usd.toString() };
      return { issuer, address, balance: balances.JPYLA, balances };
    },
    issue: (key: string, vasp: Vasp, input: z.output<typeof issueInput>) =>
      withIssuer(() => issue(key, vasp, input)),
    deposit: (key: string, vasp: Vasp, { token, to, amount }: MintInput) =>
      exclusive(database, `deposit:${vasp}`, () =>
        send(vasp, {
          action: "deposit",
          requestId: key,
          // VASP はリクエスト本文で再送を照合するため、既定通貨では token を省く。
          ...(token !== "JPYLA" && { token }),
          to,
          amount: String(amount),
        }),
      ),
    mint: (key: string, input: MintInput) =>
      withIssuer(async () => {
        if (input.token === "USDLA")
          return transactions.submit(key, input, () => chain.mint(input));
        throw new ServiceError(
          "USE_TREASURY",
          "JPYLA は VASP の自己勘定へ発行してから入金してください。",
          400,
        );
      }),
  };
}
