import { ServiceError } from "@ledgera/shared/errors";
import type { Quote } from "@ledgera/shared/quote";
import type { Hex } from "viem";
import { z } from "zod";

const maxAmount = (1n << 256n) - 1n;
const amount = z
  .string()
  .regex(/^[1-9][0-9]{0,77}$/)
  .pipe(z.string().refine((value) => BigInt(value) <= maxAmount));
const tokenName = z.enum(["tJPY", "tUSD"]);
export const quoteInput = z
  .strictObject({
    sellToken: tokenName,
    buyToken: tokenName,
    sellAmount: amount.optional(),
    buyAmount: amount.optional(),
  })
  .refine(
    (value) =>
      value.sellToken !== value.buyToken &&
      (value.sellAmount === undefined) !== (value.buyAmount === undefined),
  );
export type QuoteInput = z.infer<typeof quoteInput>;
export type QuoteWire = Pick<
  Quote,
  "maker" | "taker" | "makerToken" | "takerToken"
> & {
  makerAmount: string;
  takerAmount: string;
  nonce: Hex;
  expiry: number;
};
export const rateInput = z
  .string()
  .regex(/^\d{1,10}(?:\.\d{1,12})?$/)
  .refine((value) => /[1-9]/.test(value));
export const swapSettingsInput = z.strictObject({
  rate: rateInput,
  enabled: z.boolean(),
});
export const rfqRate = rateInput.transform((value) => {
  const [whole, decimal = ""] = value.split(".");
  return { yen: BigInt(whole + decimal), usd: 10n ** BigInt(decimal.length) };
});

export function priceTrade(
  rate: z.infer<typeof rfqRate>,
  buy: z.infer<typeof tokenName>,
  requested: { takerAmount?: string; makerAmount?: string },
) {
  const [numerator, denominator] =
    buy === "tUSD" ? [rate.yen, rate.usd] : [rate.usd, rate.yen];
  const taker =
    requested.takerAmount === undefined
      ? (BigInt(requested.makerAmount ?? 0) * numerator + denominator - 1n) /
        denominator
      : BigInt(requested.takerAmount);
  const maker =
    requested.makerAmount === undefined
      ? (taker * denominator) / numerator
      : BigInt(requested.makerAmount);
  if (maker === 0n || taker === 0n || maker >= maxAmount || taker >= maxAmount)
    throw new ServiceError(
      "RFQ_AMOUNT_OUT_OF_RANGE",
      "Quote amounts are outside the supported range",
      422,
    );
  return { makerAmount: maker.toString(), takerAmount: taker.toString() };
}

export function quoteTyped(quote: QuoteWire): Quote {
  return {
    ...quote,
    makerAmount: BigInt(quote.makerAmount),
    takerAmount: BigInt(quote.takerAmount),
    expiry: BigInt(quote.expiry),
    nonce: BigInt(quote.nonce),
  };
}
