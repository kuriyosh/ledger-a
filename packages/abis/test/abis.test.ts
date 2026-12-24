import { expect, test } from "vitest";
import {
  consortiumSafeAbi,
  kycRegistryAbi,
  managedCurrencyAbi,
} from "../src/index.ts";

test("exports the Forge ABI for the Registry, token, and Safe", () => {
  expect(kycRegistryAbi).toContainEqual(
    expect.objectContaining({ type: "function", name: "isActive" }),
  );
  expect(managedCurrencyAbi).toContainEqual(
    expect.objectContaining({
      type: "function",
      name: "transferWithChainHash",
    }),
  );
  expect(consortiumSafeAbi).toContainEqual(
    expect.objectContaining({ type: "function", name: "getTransactionHash" }),
  );
});
