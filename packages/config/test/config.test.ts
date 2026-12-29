import { zeroAddress } from "viem";
import { expect, test } from "vitest";
import { defineLedgerChain, deploymentSchema } from "../src/index.ts";

const address = "0x1111111111111111111111111111111111111111";
const deployment = {
  environment: "op",
  chainId: 901,
  receiptLog: address,
  bootstrapHash: `0x${"1".repeat(64)}`,
  relay: {
    gateway: address,
    tokens: [address, address],
    registry: address,
    ledgerAccountImplementation: address,
    exchangeExecutor: address,
    exchangeRegistry: address,
    mockUsdc: address,
    forwarder: address,
    salt: `0x${"0".repeat(64)}`,
    signers: { "1": address },
  },
  receiptSigner: address,
  enforcementBlock: 3,
  auditStartBlock: 4,
  contracts: {
    kycRegistry: address,
    blocklist: address,
    ledgerForwarder: address,
    JPYLA: address,
    USDLA: address,
    exchangeExecutor: address,
    exchangeRegistry: address,
    currencyRegistry: address,
    mockUsdc: address,
    consortiumSafe: address,
  },
  vasps: { network: 0, a: 1, b: 2 },
};

test("uses the deployed chain ID and starts auditing after bootstrap", () => {
  const parsed = deploymentSchema.parse(deployment);
  const url = "http://127.0.0.1:18545";
  const chain = defineLedgerChain(parsed.chainId, url);
  expect(chain.id).toBe(deployment.chainId);
  expect(chain.rpcUrls.default.http).toEqual([url]);
});

test.each([
  { environment: "raft" },
  { bootstrapHash: undefined },
  { receiptLog: undefined },
  { chainId: 0 },
  { chainId: 1.5 },
  { receiptSigner: undefined },
  { receiptSigner: zeroAddress },
  { auditStartBlock: 3 },
])("rejects invalid deployment fields %j", (fields) => {
  expect(deploymentSchema.safeParse({ ...deployment, ...fields }).success).toBe(
    false,
  );
});
