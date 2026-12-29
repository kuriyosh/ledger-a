import type { Order } from "@ledgera/shared/quote";
import { type Address, getAddress, type Hex, isAddress } from "viem";
import { z } from "zod";

const maxAmount = (1n << 256n) - 1n;
const amount = z
  .string()
  .regex(/^[1-9][0-9]{0,77}$/)
  .pipe(z.string().refine((value) => BigInt(value) <= maxAmount));
const tokenName = z.enum(["JPYLA", "USDLA", "mockUsdc"]);
export const quoteInput = z
  .strictObject({
    vaspId: z.int().positive().max(0xffffffff).optional(),
    recipient: z
      .string()
      .refine((v) => isAddress(v))
      .transform((v) => getAddress(v))
      .optional(),
    beneficiaryName: z
      .object({
        primaryIdentifier: z.string().trim().min(1).max(200),
        secondaryIdentifier: z.string().trim().min(1).max(200),
      })
      .optional(),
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
export type QuoteWire = {
  vaspId: number;
  exactOutput: boolean;
  recipient: Address;
  beneficiaryVaspId: number;
  beneficiaryName?: QuoteInput["beneficiaryName"];
  maker: Address;
  taker: Address;
  makerToken: Address;
  takerToken: Address;
  makerAmount: string;
  takerAmount: string;
  nonce: Hex;
  expiry: number;
};
export const rateInput = z
  .string()
  .regex(/^\d{1,10}(?:\.\d{1,12})?$/)
  .refine((value) => /[1-9]/.test(value));
export const swapSettingsInput = z
  .strictObject({
    rate: rateInput,
    enabled: z.boolean(),
    allowance: amount.or(z.literal("0")),
    requestId: z.uuidv7(),
  })
  .refine((value) =>
    value.enabled ? value.allowance !== "0" : value.allowance === "0",
  );
export const rfqRate = rateInput.transform((value) => {
  const [whole, decimal = ""] = value.split(".");
  return { yen: BigInt(whole + decimal), usd: 10n ** BigInt(decimal.length) };
});

export function quoteTyped(q: QuoteWire): Order {
  const sell = BigInt(q.takerAmount),
    buy = BigInt(q.makerAmount);
  return {
    vaspId: q.vaspId,
    inventory: q.maker,
    payer: q.taker,
    recipient: q.recipient,
    tokenIn: q.takerToken,
    tokenOut: q.makerToken,
    exactOutput: q.exactOutput,
    amount: q.exactOutput ? buy : sell,
    limit: q.exactOutput ? sell : buy,
    deadline: BigInt(q.expiry),
    salt: q.nonce,
  };
}
