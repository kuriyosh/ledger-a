import { randomBytes } from "node:crypto";
import { ledgerTokenAbi } from "@ledgera/abis";
import type { Deployment } from "@ledgera/config";
import { ServiceError } from "@ledgera/shared/errors";
import { hashQuote } from "@ledgera/shared/quote";
import { type Address, bytesToHex } from "viem";
import type { registryChain } from "./chain.ts";
import { approvalWindow, type Swap, type SwapStore } from "./db/swaps.ts";
import {
  priceTrade,
  type QuoteInput,
  type QuoteWire,
  quoteTyped,
  rfqRate,
} from "./quote-model.ts";

const now = () => Math.floor(Date.now() / 1000);
const unavailable = () =>
  new ServiceError(
    "SWAP_UNAVAILABLE",
    "この VASP は現在スワップを受け付けていません。",
    409,
  );

export function quoteService(
  store: SwapStore,
  chain: ReturnType<typeof registryChain>,
  deployment: Deployment,
  ownId: number,
  maker?: Address,
) {
  const { contracts } = deployment;
  const domain = {
    chainId: deployment.chainId,
    verifyingContract: contracts.atomicSwap,
  };
  const hash = (quote: QuoteWire) => hashQuote(domain, quoteTyped(quote));
  const symbol = (token: Address) =>
    token === contracts.tJPY ? "tJPY" : "tUSD";
  function view(row: Swap) {
    return {
      id: row.id,
      requestId: row.requestId,
      quote: row.quote,
      rate: row.rate,
      sellToken: symbol(row.quote.takerToken),
      buyToken: symbol(row.quote.makerToken),
      status:
        row.status === "pending" && row.quote.expiry <= now()
          ? "expired"
          : row.status,
      txHash: row.txHash && bytesToHex(row.txHash),
      submittedTxHash: row.submittedTxHash && bytesToHex(row.submittedTxHash),
      receiptSeq: row.receiptSeq?.toString() ?? null,
      blockNumber: row.blockNumber?.toString() ?? null,
      blockHash: row.blockHash && bytesToHex(row.blockHash),
      errorCode: row.errorCode,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
  async function check(quote: QuoteWire) {
    if (!maker || quote.maker !== maker) throw unavailable();
    const block = await chain.client.getBlock({ blockTag: "latest" });
    async function available(token: Address, owner: Address) {
      const config = {
        address: token,
        abi: ledgerTokenAbi,
        args: [owner],
        blockHash: block.hash,
        requireCanonical: true,
      } as const;
      const [balance, frozen, blocked] = await Promise.all([
        chain.client.readContract({ ...config, functionName: "balanceOf" }),
        chain.client.readContract({
          ...config,
          functionName: "getFrozenTokens",
        }),
        chain.client.readContract({ ...config, functionName: "isFrozen" }),
      ]);
      if (blocked)
        throw new ServiceError(
          "ACCOUNT_FROZEN",
          "口座が凍結されています。",
          409,
        );
      return balance - frozen;
    }
    const [customer, treasury, sell, buy] = await Promise.all([
      chain.account(quote.taker, block.hash),
      chain.account(maker, block.hash),
      available(quote.takerToken, quote.taker),
      available(quote.makerToken, maker),
    ]);
    if (
      customer.vaspId !== ownId ||
      customer.kind !== 1 ||
      customer.status !== 1
    )
      throw new ServiceError(
        "ACCOUNT_NOT_ELIGIBLE",
        "顧客口座が有効ではありません。",
        409,
      );
    if (
      treasury.vaspId !== ownId ||
      treasury.kind !== 2 ||
      treasury.status !== 1
    )
      throw new ServiceError(
        "TREASURY_UNAVAILABLE",
        "自社の自己勘定が有効ではありません。",
        409,
      );
    if (sell < BigInt(quote.takerAmount))
      throw new ServiceError(
        "INSUFFICIENT_AVAILABLE_BALANCE",
        "顧客の残高が不足しています。",
        409,
      );
    if (buy < BigInt(quote.makerAmount))
      throw new ServiceError(
        "INSUFFICIENT_TREASURY_BALANCE",
        "自己勘定の残高が不足しています。",
        409,
      );
  }
  return {
    async acquire(customerId: string, taker: Address, input: QuoteInput) {
      const { rate, enabled } = await store.settings();
      if (!enabled || !maker) throw unavailable();
      const quote: QuoteWire = {
        maker,
        taker,
        takerToken: contracts[input.sellToken],
        makerToken: contracts[input.buyToken],
        ...priceTrade(rfqRate.parse(rate), input.buyToken, {
          takerAmount: input.sellAmount,
          makerAmount: input.buyAmount,
        }),
        nonce: bytesToHex(randomBytes(32)),
        expiry: now() + approvalWindow,
      };
      const quoteId = await store.quote(customerId, quote, rate, hash(quote));
      return {
        quoteId,
        rate,
        sellAmount: quote.takerAmount,
        buyAmount: quote.makerAmount,
        expiresAt: new Date(quote.expiry * 1000),
      };
    },
    async submit(customerId: string, id: string, requestId: string) {
      const row = await store.get(id, customerId);
      if (row.requestId === requestId) return view(row);
      if (row.status !== "quoted" || row.quote.expiry <= now())
        throw new ServiceError(
          "QUOTE_EXPIRED",
          "見積もりを取り直してください。",
          409,
        );
      await check(row.quote);
      return view(await store.submit(customerId, id, requestId, hash));
    },
    async decide(
      id: string,
      action: "approve" | "reject" | "cancel",
      customerId?: string,
    ) {
      const row = await store.get(id, customerId);
      if (row.status !== "pending" || row.quote.expiry <= now())
        throw new ServiceError(
          "SWAP_CONFLICT",
          "この申請は承認待ちではありません。",
          409,
        );
      if (action !== "approve")
        return view(
          await store.decide(row, {
            status: action === "cancel" ? "cancelled" : "rejected",
          }),
        );
      try {
        await check(row.quote);
      } catch (error) {
        if (!(error instanceof ServiceError)) throw error;
        return view(
          await store.decide(row, { status: "failed", errorCode: error.code }),
        );
      }
      return view(await store.decide(row, { status: "submitted" }));
    },
    async get(customerId: string, id: string) {
      return view(await store.get(id, customerId));
    },
    async list(customerId: string, limit: number) {
      return (await store.list(customerId, limit)).map(view);
    },
    async overview() {
      const [settings, rows, balances] = await Promise.all([
        store.settings(),
        store.history(),
        maker ? chain.balances(maker) : null,
      ]);
      return {
        settings,
        balances,
        swaps: rows.map(({ row, familyName, givenName }) => ({
          ...view(row),
          customerId: row.customerId,
          familyName,
          givenName,
        })),
      };
    },
    async balances(id: string) {
      const { quote } = await store.get(id);
      const [customer, treasury] = await Promise.all([
        chain.balances(quote.taker),
        chain.balances(quote.maker),
      ]);
      return { customer, treasury };
    },
    configure: (input: { rate: string; enabled: boolean }) =>
      store.configure(input),
  };
}
