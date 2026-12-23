import { atomicSwapAbi, ledgerTokenAbi } from "@ledgera/abis";
import type { Deployment } from "@ledgera/config";
import { hashQuote, signQuote } from "@ledgera/shared/quote";
import {
  encodeFunctionData,
  getAbiItem,
  type Hex,
  type LocalAccount,
  parseEventLogs,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from "viem";
import type { registryChain } from "./chain.ts";
import type { ForwardPayload } from "./db/transfers.ts";
import { type QuoteWire, quoteTyped } from "./quote-model.ts";
import { matchesForwardCall } from "./sequencer-relay.ts";
import type { transferChain } from "./transfer-chain.ts";

const filledEvent = getAbiItem({ abi: atomicSwapAbi, name: "Filled" });

export function swapChain(
  client: ReturnType<typeof registryChain>["client"],
  deployment: Deployment,
  transfers: Pick<
    ReturnType<typeof transferChain>,
    "sign" | "nonce" | "finalizedRequest"
  >,
  maker?: LocalAccount,
) {
  const address = deployment.contracts.atomicSwap;
  const domain = { chainId: deployment.chainId, verifyingContract: address };

  return {
    async plan(signer: LocalAccount, wire: QuoteWire) {
      if (
        !maker ||
        maker.address !== wire.maker ||
        signer.address !== wire.taker
      )
        throw new Error("Swap signer mismatch");
      const quote = quoteTyped(wire);
      const signature = await signQuote(maker, domain, quote);
      const approve = (to: Hex, amount: bigint) => ({
        to,
        gas: 100_000n,
        data: encodeFunctionData({
          abi: ledgerTokenAbi,
          functionName: "approve",
          args: [address, amount],
        }),
      });
      const fill = {
        to: address,
        gas: 500_000n,
        data: encodeFunctionData({
          abi: atomicSwapAbi,
          functionName: "fill",
          args: [quote, signature],
        }),
      };
      // Rejected intents can shorten either signer's deadline without consuming a nonce.
      let deadline = wire.expiry;
      while (deadline > Math.floor(Date.now() / 1000)) {
        const [customer, treasury] = await Promise.all([
          transfers.sign(
            signer,
            [approve(quote.takerToken, quote.takerAmount), fill],
            deadline,
          ),
          transfers.sign(
            maker,
            [approve(quote.makerToken, quote.makerAmount)],
            deadline,
          ),
        ]);
        const [payment, exchange] = customer.requests;
        const [delivery] = treasury.requests;
        if (payment.deadline === delivery.deadline)
          return {
            ...customer,
            requests: [payment, delivery, exchange],
            makerNonce: treasury.nonce,
            signature,
          };
        deadline = Math.min(payment.deadline, delivery.deadline);
      }
      throw new Error("Swap deadline elapsed");
    },
    async fills(blockHash: Hex) {
      const records = await client.getLogs({
        address,
        blockHash,
        event: filledEvent,
        strict: true,
      });
      return records.map(({ args, transactionHash }) => ({
        quoteHash: args.quoteHash,
        transactionHash,
      }));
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
        const digest = hashQuote(domain, quoteTyped(wire));
        const filled = parseEventLogs({
          abi: [filledEvent],
          eventName: "Filled",
          logs: receipt.logs.filter(
            (log) => log.address.toLowerCase() === address.toLowerCase(),
          ),
          strict: true,
        }).some((log) => log.args.quoteHash === digest);
        return { ...receipt, matches, filled };
      } catch (error) {
        if (
          !(error instanceof TransactionNotFoundError) &&
          !(error instanceof TransactionReceiptNotFoundError)
        )
          throw error;
      }
    },
    nonce: transfers.nonce,
    finalizedRequest: transfers.finalizedRequest,
  };
}
