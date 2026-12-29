import {
  exchangeExecutorAbi,
  ledgerForwarderAbi,
  ledgerTokenAbi,
} from "@ledgera/abis";
import type { Deployment } from "@ledgera/config";
import {
  type ForwardSigner,
  hashForwardRequest,
} from "@ledgera/shared/forward-request";
import { hashOrder } from "@ledgera/shared/quote";
import { settlement } from "@ledgera/shared/settlement";
import {
  encodeFunctionData,
  getAbiItem,
  type Hex,
  parseEventLogs,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from "viem";
import type { registryChain } from "./chain.ts";
import type { ForwardPayload } from "./db/transfers.ts";
import { type QuoteWire, quoteTyped } from "./quote-model.ts";
import { matchesForwardCall } from "./sequencer-relay.ts";
import type { transferChain } from "./transfer-chain.ts";

const filledEvent = getAbiItem({ abi: exchangeExecutorAbi, name: "Exchanged" });

export function swapChain(
  client: ReturnType<typeof registryChain>["client"],
  deployment: Deployment,
  transfers: Pick<
    ReturnType<typeof transferChain>,
    "sign" | "chainHash" | "finalizedRequest" | "parties"
  >,
) {
  const address = deployment.contracts.exchangeExecutor;
  const domain = { chainId: deployment.chainId, verifyingContract: address };

  return {
    async funding(wire: QuoteWire) {
      const block = await client.getBlock({ blockTag: settlement.blockTag });
      const options = {
        blockHash: block.hash,
        requireCanonical: true,
        address: wire.takerToken,
        abi: ledgerTokenAbi,
        args: [wire.taker],
      } as const;
      const external = wire.takerToken === deployment.contracts.mockUsdc;
      const [parties, balance, frozen, blocked] = await Promise.all([
        transfers.parties(wire.taker, wire.recipient, block.hash),
        client.readContract({ ...options, functionName: "balanceOf" }),
        external
          ? 0n
          : client.readContract({
              ...options,
              functionName: "getFrozenTokens",
            }),
        external
          ? false
          : client.readContract({ ...options, functionName: "isFrozen" }),
      ]);
      const eligible =
        parties.payerEligible &&
        parties.recipient.eligible &&
        parties.recipient.customer &&
        parties.recipient.vaspId === wire.beneficiaryVaspId;
      return { blockHash: block.hash, balance, frozen, eligible, blocked };
    },
    async plan(
      signer: ForwardSigner,
      wire: QuoteWire,
      id: string,
      approvalExpiry?: number,
    ) {
      if (signer.address !== wire.taker) throw Error("Exchange payer mismatch");
      const order = quoteTyped(wire);
      const deadline = Math.min(wire.expiry, approvalExpiry ?? wire.expiry);
      const data = encodeFunctionData({
        abi: exchangeExecutorAbi,
        functionName:
          order.payer === order.recipient ? "exchange" : "exchangeTransfer",
        args: [order, "0x"],
      });
      const call = { to: address, gas: 850000n, data };
      const result = await transfers.sign(signer, id, call, deadline);
      return { firstBlock: result.firstBlock, requests: [result.request] };
    },
    async receipt(hash: Hex, wire: QuoteWire, commands: ForwardPayload[]) {
      try {
        const [transaction, receipt] = await Promise.all([
          client.getTransaction({ hash }),
          client.getTransactionReceipt({ hash }),
        ]);
        if (
          transaction.hash !== hash ||
          receipt.transactionHash !== hash ||
          transaction.blockHash !== receipt.blockHash
        )
          return;
        const matches =
          transaction.to?.toLowerCase() ===
            deployment.contracts.ledgerForwarder.toLowerCase() &&
          matchesForwardCall(transaction.input, commands);
        const forwarder = deployment.contracts.ledgerForwarder;
        const signingDomain = {
          chainId: deployment.chainId,
          verifyingContract: forwarder,
        };
        const calls = commands.map((c) => ({
          ...c,
          value: BigInt(c.value),
          gas: BigInt(c.gas),
        }));
        if (calls.length !== 1) throw Error("Expected one customer exchange");
        const expected = hashForwardRequest(signingDomain, calls[0]);
        const updates = parseEventLogs({
          abi: ledgerForwarderAbi,
          eventName: "ChainHashUpdated",
          logs: receipt.logs.filter(
            (log) => log.address.toLowerCase() === forwarder.toLowerCase(),
          ),
          strict: true,
        });
        const update = updates[0]?.args;
        const advanced =
          updates.length === 1 &&
          update.signer === wire.taker &&
          update.requestId === calls[0].requestId &&
          update.prevChainHash === calls[0].prevChainHash &&
          update.chainHash === expected;
        const digest = hashOrder(domain, quoteTyped(wire));
        const filled = parseEventLogs({
          abi: [filledEvent],
          eventName: "Exchanged",
          logs: receipt.logs.filter(
            (log) => log.address.toLowerCase() === address.toLowerCase(),
          ),
          strict: true,
        }).find((log) => log.args.orderHash === digest)?.args;
        return {
          ...receipt,
          matches,
          filled:
            matches &&
            advanced &&
            !!filled &&
            filled.inventory === wire.maker &&
            filled.payer === wire.taker &&
            filled.recipient === wire.recipient &&
            filled.vaspId === wire.vaspId &&
            filled.tokenIn === wire.takerToken &&
            filled.tokenOut === wire.makerToken &&
            (wire.exactOutput
              ? filled.amountIn <= BigInt(wire.takerAmount) &&
                filled.amountOut === BigInt(wire.makerAmount)
              : filled.amountIn === BigInt(wire.takerAmount) &&
                filled.amountOut >= BigInt(wire.makerAmount)),
          settledIn: filled?.amountIn,
          settledOut: filled?.amountOut,
        };
      } catch (error) {
        if (
          !(error instanceof TransactionNotFoundError) &&
          !(error instanceof TransactionReceiptNotFoundError)
        )
          throw error;
      }
    },
    chainHash: transfers.chainHash,
    finalizedRequest: transfers.finalizedRequest,
  };
}
