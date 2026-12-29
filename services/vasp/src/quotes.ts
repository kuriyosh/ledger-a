import { randomBytes } from "node:crypto";
import {
  exchangeRegistryAbi,
  kycRegistryAbi,
  ledgerTokenAbi,
} from "@ledgera/abis";
import type { Deployment } from "@ledgera/config";
import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import type { ForwardSigner } from "@ledgera/shared/forward-request";
import { hashOrder } from "@ledgera/shared/quote";
import { settlement } from "@ledgera/shared/settlement";
import {
  type Address,
  bytesToHex,
  encodeFunctionData,
  formatUnits,
  maxUint256,
} from "viem";
import type { z } from "zod";
import type { registryChain } from "./chain.ts";
import { quoteLifetime, type Swap, type SwapStore } from "./db/swaps.ts";
import { claim, type IntentStore } from "./intents.ts";
import {
  type QuoteInput,
  type QuoteWire,
  quoteTyped,
  rfqRate,
  type swapSettingsInput,
} from "./quote-model.ts";

const now = () => Math.floor(Date.now() / 1000);
const unavailable = () =>
  new ServiceError(
    "SWAP_UNAVAILABLE",
    "指定した事業者の交換条件を利用できません。",
    409,
  );
const symbols = ["JPYLA", "USDLA", "mockUsdc"] as const;

export function quoteService(
  store: SwapStore,
  chain: ReturnType<typeof registryChain>,
  deployment: Deployment,
  ownId: number,
  maker: ForwardSigner | undefined,
  intents: IntentStore,
  db: Awaited<ReturnType<typeof openDatabase>>["db"],
  defaultRate: string,
) {
  const { contracts } = deployment;
  const market = {
    abi: exchangeRegistryAbi,
    address: contracts.exchangeRegistry,
  } as const;
  const domain = {
    chainId: deployment.chainId,
    verifyingContract: contracts.exchangeExecutor,
  };
  const symbol = (address: Address) =>
    symbols.find((key) => contracts[key] === address);
  function view(row: Swap) {
    return {
      id: row.id,
      requestId: row.requestId,
      quote: row.quote,
      rate: row.rate,
      sellToken: symbol(row.quote.takerToken),
      buyToken: symbol(row.quote.makerToken),
      settledIn: row.settledIn?.toString() ?? null,
      settledOut: row.settledOut?.toString() ?? null,
      status: row.status,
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

  async function settings() {
    const t = await chain.client.readContract({
      ...market,
      functionName: "terms",
      args: [ownId, contracts.JPYLA, contracts.USDLA],
    });
    return {
      enabled: t.isActive && Number(t.validUntil) > now(),
      rate: t.rateNumerator
        ? formatUnits((t.rateDenominator * 10n ** 12n) / t.rateNumerator, 12)
        : defaultRate,
      validUntil: Number(t.validUntil),
    };
  }

  async function configure(input: z.infer<typeof swapSettingsInput>) {
    if (!maker || BigInt(input.allowance) >= maxUint256) throw unavailable();
    const id = input.requestId;
    await db.transaction((tx) =>
      claim(tx, id, "inventory", "terms", id, input),
    );
    const previous = await intents.load(id);
    const { yen, usd } = rfqRate.parse(input.rate);
    const validUntil = BigInt(now() + 86400);
    const offers = symbols.flatMap((sell) =>
      symbols
        .filter((buy) => sell !== buy)
        .map((buy) => ({
          tokenIn: contracts[sell],
          tokenOut: contracts[buy],
          rateNumerator: buy === "JPYLA" ? yen : usd,
          rateDenominator: sell === "JPYLA" ? yen : usd,
          isActive: input.enabled,
          validUntil,
        })),
    );
    const calls = symbols.map((token) => ({
      to: contracts[token],
      gas: 150000n,
      data: encodeFunctionData({
        abi: ledgerTokenAbi,
        functionName: "approve",
        args: [
          contracts.exchangeExecutor,
          input.enabled ? BigInt(input.allowance) : 0n,
        ],
      }),
    }));
    calls.push({
      to: market.address,
      gas: 1200000n,
      data: encodeFunctionData({
        abi: market.abi,
        functionName: "setTerms",
        args: [offers],
      }),
    });
    const result = previous
      ? await intents.resolve(previous)
      : await intents.forward(
          (await chain.reader.signBatch(maker, id, calls, now() + 300))
            .requests,
          id,
        );
    if (result.status === "rejected")
      throw new ServiceError(
        result.code,
        "交換条件を登録できません。自己勘定の登録と権限を確認してください。",
        422,
      );
    const receipt =
      result.status === "accepted"
        ? await intents.finality(result.txHash, 8000)
        : undefined;
    if (!receipt)
      throw new ServiceError(
        "PENDING",
        "交換条件の登録を確認しています。",
        503,
      );
    if (receipt.status !== "0x1") throw unavailable();
    return settings();
  }

  return {
    configure,
    async acquire(customerId: string, taker: Address, input: QuoteInput) {
      const id = input.vaspId ?? ownId;
      const tokenIn = contracts[input.sellToken],
        tokenOut = contracts[input.buyToken];
      if (input.recipient === taker)
        throw new ServiceError(
          "INVALID_RECIPIENT",
          "本人宛ての両替では受取人を指定しないでください。",
          422,
        );
      const recipient = input.recipient ?? taker;
      const exactOutput = input.buyAmount !== undefined;
      const block = await chain.client.getBlock({
        blockTag: settlement.blockTag,
      });
      const at = {
        ...market,
        blockHash: block.hash,
        requireCanonical: true,
      } as const;
      const [terms, beneficiary, eligible] = await Promise.all([
        chain.client.readContract({
          ...at,
          functionName: "terms",
          args: [id, tokenIn, tokenOut],
        }),
        chain.account(recipient, block.hash),
        chain.client.readContract({
          abi: kycRegistryAbi,
          address: contracts.kycRegistry,
          blockHash: block.hash,
          requireCanonical: true,
          functionName: "isHolder",
          args: [recipient],
        }),
      ]);
      if (!terms.isActive || Number(terms.validUntil) <= now())
        throw unavailable();
      if (!eligible || beneficiary.kind !== 1)
        throw new ServiceError(
          "ACCOUNT_NOT_ELIGIBLE",
          "受取人の顧客口座が有効ではありません。",
          409,
        );
      if (beneficiary.vaspId !== ownId && !input.beneficiaryName)
        throw new ServiceError(
          "BENEFICIARY_NAME_REQUIRED",
          "受取人の氏名を指定してください。",
          422,
        );
      const [inventory, cost, received] = await chain.client
        .readContract({
          ...at,
          functionName: "quote",
          args: [
            id,
            tokenIn,
            tokenOut,
            exactOutput,
            BigInt(input.buyAmount ?? input.sellAmount ?? 0),
          ],
        })
        .catch(() => {
          throw unavailable();
        });
      if (cost >= maxUint256 || received >= maxUint256) throw unavailable();
      const quote: QuoteWire = {
        vaspId: id,
        exactOutput,
        recipient,
        beneficiaryVaspId: beneficiary.vaspId,
        beneficiaryName: input.beneficiaryName,
        maker: inventory,
        taker,
        takerToken: tokenIn,
        makerToken: tokenOut,
        makerAmount: String(received),
        takerAmount: String(cost),
        nonce: bytesToHex(randomBytes(32)),
        expiry: Math.min(now() + quoteLifetime, Number(terms.validUntil)),
      };
      const rate = formatUnits(
        (terms.rateNumerator * 10n ** 18n) / terms.rateDenominator,
        18,
      );
      const quoteId = await store.quote(
        customerId,
        quote,
        rate,
        hashOrder(domain, quoteTyped(quote)),
      );
      return {
        quoteId,
        vaspId: id,
        recipient,
        rate,
        sellAmount: quote.takerAmount,
        buyAmount: quote.makerAmount,
        expiresAt: new Date(quote.expiry * 1000),
      };
    },
    async submit(customerId: string, id: string, requestId: string) {
      return view(await store.submit(customerId, id, requestId));
    },
    async get(customerId: string, id: string) {
      return view(await store.get(id, customerId));
    },
    async list(customerId: string, limit: number) {
      return (await store.list(customerId, limit)).map(view);
    },
    async overview() {
      const [config, rows, balances] = await Promise.all([
        settings(),
        store.history(),
        maker ? chain.balances(maker.address) : null,
      ]);
      return {
        settings: config,
        balances,
        swaps: rows.map(({ row, familyName, givenName }) => ({
          ...view(row),
          customerId: row.customerId,
          familyName,
          givenName,
        })),
      };
    },
  };
}
