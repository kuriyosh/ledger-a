import { expect, test } from "vitest";
import { quoteInput, rfqRate, swapSettingsInput } from "../src/quote-model.ts";

test("represents exchange rates as exact integer ratios", () => {
  expect(rfqRate.parse("155.20")).toEqual({ yen: 15520n, usd: 100n });
  expect(rfqRate.parse("0.000000000001")).toEqual({
    yen: 1n,
    usd: 1000000000000n,
  });
  expect(
    swapSettingsInput.safeParse({ enabled: true, rate: "150" }).success,
  ).toBe(false);
});
test("accepts an explicit exchange provider and external currency without enabling standalone USDC transfers", () => {
  const order = {
    vaspId: 2,
    sellToken: "mockUsdc",
    buyToken: "USDLA",
    buyAmount: "5000",
  };
  expect(quoteInput.parse(order)).toEqual(order);
  expect(quoteInput.safeParse({ ...order, recipient: "invalid" }).success).toBe(
    false,
  );
  expect(quoteInput.safeParse({ ...order, vaspId: 0 }).success).toBe(false);
});
test("rejects invalid amounts, token pairs and nonpositive rates", () => {
  expect(
    quoteInput.safeParse({
      sellToken: "USDLA",
      buyToken: "JPYLA",
      sellAmount: "10",
      buyAmount: "20",
    }).success,
  ).toBe(false);
  expect(
    quoteInput.safeParse({
      sellToken: "USDLA",
      buyToken: "USDLA",
      sellAmount: "10",
    }).success,
  ).toBe(false);
  expect(
    quoteInput.safeParse({
      sellToken: "USDLA",
      buyToken: "JPYLA",
      sellAmount: "not a number",
    }).success,
  ).toBe(false);
  expect(rfqRate.safeParse("0.0").success).toBe(false);
});
