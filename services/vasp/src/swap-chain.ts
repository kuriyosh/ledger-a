import {
  exchangeExecutorAbi,
  kycRegistryAbi,
  ledgerForwarderAbi,
  ledgerTokenAbi,
  travelRuleComplianceAbi,
} from "@ledgera/abis";
import type { Deployment } from "@ledgera/config";
import {
  hashForwardBatch,
  hashForwardRequest,
} from "@ledgera/shared/forward-request";
import { hashOrder } from "@ledgera/shared/quote";
import {
  encodeAbiParameters,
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

const filledEvent = getAbiItem({ abi: exchangeExecutorAbi, name: "Exchanged" });
const proofType = getAbiItem({
  abi: travelRuleComplianceAbi,
  name: "consumeExchange",
}).inputs[0];

export function swapChain(
  client: ReturnType<typeof registryChain>["client"],
  deployment: Deployment,
  transfers: Pick<
    ReturnType<typeof transferChain>,
    "sign" | "signBatch" | "chainHash" | "finalizedRequest"
  >,
) {
  const address = deployment.contracts.exchangeExecutor;
  const domain = { chainId: deployment.chainId, verifyingContract: address };

  return {
    async funding(wire: QuoteWire) {
      const block = await client.getBlock({ blockTag: "finalized" });
      const options = {
        blockHash: block.hash,
        requireCanonical: true,
        address: wire.takerToken,
        abi: ledgerTokenAbi,
        args: [wire.taker],
      } as const;
      const external = wire.takerToken === deployment.contracts.mockUsdc;
      const [eligible, balance, frozen, blocked] = await Promise.all([
        client.readContract({
          ...options,
          address: deployment.contracts.kycRegistry,
          abi: kycRegistryAbi,
          functionName: "isHolder",
        }),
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
      return { blockHash: block.hash, balance, frozen, eligible, blocked };
    },
    async plan(
      signer: LocalAccount,
      wire: QuoteWire,
      id: string,
      proof?: {
        attestation: import("@ledgera/shared/travel-rule").TravelRuleAttestation;
        signature: Hex;
      },
    ) {
      if (signer.address !== wire.taker) throw Error("Exchange payer mismatch");
      const order = quoteTyped(wire);
      const external = order.tokenIn === deployment.contracts.mockUsdc;
      const authorization = external
        ? await signer.signTypedData({
            domain: {
              name: "Mock USDC",
              version: "2",
              chainId: domain.chainId,
              verifyingContract: order.tokenIn,
            },
            types: {
              ReceiveWithAuthorization: [
                { name: "from", type: "address" },
                { name: "to", type: "address" },
                { name: "value", type: "uint256" },
                { name: "validAfter", type: "uint256" },
                { name: "validBefore", type: "uint256" },
                { name: "nonce", type: "bytes32" },
              ],
            },
            primaryType: "ReceiveWithAuthorization",
            message: {
              from: signer.address,
              to: address,
              value: BigInt(wire.takerAmount),
              validAfter: 0n,
              validBefore: order.deadline,
              nonce: hashOrder(domain, order),
            },
          })
        : "0x";
      const approval = proof
        ? encodeAbiParameters(
            [proofType, { type: "bytes" }],
            [proof.attestation, proof.signature],
          )
        : "0x";
      const data =
        order.payer === order.recipient
          ? encodeFunctionData({
              abi: exchangeExecutorAbi,
              functionName: "exchange",
              args: [order, authorization],
            })
          : encodeFunctionData({
              abi: exchangeExecutorAbi,
              functionName: "exchangeTransfer",
              args: [order, authorization, approval],
            });
      const call = { to: address, gas: 850000n, data };
      if (external) {
        const result = await transfers.sign(signer, id, call, wire.expiry);
        return { firstBlock: result.firstBlock, requests: [result.request] };
      }
      const approve = (amount: bigint) => ({
        signer,
        to: order.tokenIn,
        gas: 100000n,
        data: encodeFunctionData({
          abi: ledgerTokenAbi,
          functionName: "approve",
          args: [address, amount],
        }),
      });
      return transfers.signBatch(
        id,
        [approve(BigInt(wire.takerAmount)), { ...call, signer }, approve(0n)],
        wire.expiry,
      );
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
        const expected =
          calls.length === 1
            ? hashForwardRequest(signingDomain, calls[0])
            : hashForwardBatch(signingDomain, calls, wire.taker);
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
