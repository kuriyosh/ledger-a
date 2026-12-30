import {
  exchangeExecutorAbi,
  kycRegistryAbi,
  ledgerForwarderAbi,
  ledgerTokenAbi,
} from "@ledgera/abis";
import type { Deployment } from "@ledgera/config";
import {
  forwardId,
  hashForwardRequest,
  signForwardBatch,
  signForwardRequest,
} from "@ledgera/shared/forward-request";
import { settlement } from "@ledgera/shared/settlement";
import {
  type Address,
  encodeFunctionData,
  getAbiItem,
  type Hex,
  type LocalAccount,
  parseEventLogs,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from "viem";
import type { registryChain } from "./chain.ts";
import type { ForwardPayload, IncomingTransfer } from "./db/transfers.ts";
import { matchesForwardCall } from "./sequencer-relay.ts";
import { type AttestationWire, transferRef } from "./travel-rule-model.ts";

const exchangeEvent = getAbiItem({
  abi: exchangeExecutorAbi,
  name: "Exchanged",
});
const transferEvent = getAbiItem({ abi: ledgerTokenAbi, name: "Transfer" });
const forwardEvent = getAbiItem({
  abi: ledgerForwarderAbi,
  name: "ChainHashUpdated",
});
const recoverySpan = 1_000n;

export function transferChain(
  client: ReturnType<typeof registryChain>["client"],
  deployment: Deployment,
  ownId: number,
) {
  const contracts = deployment.contracts;
  const tokens = { JPYLA: contracts.JPYLA, USDLA: contracts.USDLA };
  function chainHash(address: Address, blockHash?: Hex) {
    return client.readContract({
      address: contracts.ledgerForwarder,
      abi: ledgerForwarderAbi,
      functionName: "chainHashes",
      args: [address],
      ...(blockHash && { blockHash, requireCanonical: true }),
    });
  }

  async function holder(address: Address, blockHash: Hex) {
    const options = {
      address: contracts.kycRegistry,
      abi: kycRegistryAbi,
      blockHash,
      requireCanonical: true,
      args: [address],
    } as const;
    const [eligible, account] = await Promise.all([
      client.readContract({ ...options, functionName: "isHolder" }),
      client.readContract({ ...options, functionName: "getAccount" }),
    ]);
    return { eligible, vaspId: account.vaspId, customer: account.kind === 1 };
  }

  const domain = {
    chainId: deployment.chainId,
    verifyingContract: contracts.ledgerForwarder,
  };
  type Call = { to: Address; gas: bigint; data: Hex };
  type Snapshot = { number: bigint; hash: Hex; prevChainHash: Hex };
  async function snapshot(address: Address): Promise<Snapshot> {
    const block = await client.getBlock({ blockTag: settlement.blockTag });
    return {
      number: block.number,
      hash: block.hash,
      prevChainHash: await chainHash(address, block.hash),
    };
  }
  async function sign(
    signer: LocalAccount,
    id: string,
    call: Call,
    deadline = Math.floor(Date.now() / 1000) + 300,
    base?: Snapshot,
  ) {
    const { number, prevChainHash } = base ?? (await snapshot(signer.address));
    const message = {
      from: signer.address,
      ...call,
      value: 0n,
      prevChainHash,
      requestId: forwardId(id),
      deadline,
    };
    const signature = await signForwardRequest(signer, domain, message);
    return {
      firstBlock: number,
      chainHash: hashForwardRequest(domain, message),
      request: { ...message, gas: String(call.gas), value: "0", signature },
    };
  }
  async function signBatch(
    id: string,
    calls: Array<Call & { signer: LocalAccount }>,
    deadline: number,
  ) {
    const block = await client.getBlock({ blockTag: settlement.blockTag });
    const signers = new Map(calls.map((c) => [c.signer.address, c.signer]));
    const heads = new Map(
      await Promise.all(
        [...signers.keys()].map(
          async (from) => [from, await chainHash(from, block.hash)] as const,
        ),
      ),
    );
    const messages = calls.map(({ signer, ...call }) => {
      const prevChainHash = heads.get(signer.address);
      if (!prevChainHash) throw Error("Missing signer head");
      return {
        ...call,
        from: signer.address,
        prevChainHash,
        value: 0n,
        deadline,
        requestId: forwardId(id),
      };
    });
    const signatures = new Map(
      await Promise.all(
        [...signers.values()].map(
          async (signer) =>
            [
              signer.address,
              await signForwardBatch(signer, domain, messages),
            ] as const,
        ),
      ),
    );
    return {
      firstBlock: block.number,
      requests: messages.map((m) => {
        const signature = signatures.get(m.from);
        if (!signature) throw Error("Missing signature");
        return { ...m, value: "0", gas: String(m.gas), signature };
      }),
    };
  }

  return {
    tokens,
    mockUsdc: contracts.mockUsdc,
    forwarder: contracts.ledgerForwarder,
    chainId: deployment.chainId,
    startBlock: BigInt(deployment.auditStartBlock),
    block(
      input: { blockNumber: bigint } | { blockTag: typeof settlement.blockTag },
    ) {
      return client.getBlock(input);
    },
    async recipient(address: Address) {
      const block = await client.getBlock({ blockTag: "latest" });
      return holder(address, block.hash);
    },
    async parties(from: Address, to: Address, blockHash?: Hex) {
      const hash =
        blockHash ?? (await client.getBlock({ blockTag: "latest" })).hash;
      const [payer, recipient] = await Promise.all([
        holder(from, hash),
        holder(to, hash),
      ]);
      return {
        payerEligible:
          payer.eligible && payer.customer && payer.vaspId === ownId,
        recipient,
        needsTravelRule: recipient.customer && recipient.vaspId !== ownId,
      };
    },
    /** トークン送金のための署名リクエストを作成する関数 */
    async plan(
      signer: LocalAccount,
      id: string,
      token: Address,
      to: Address,
      amount: bigint,
      approvalExpiry?: number,
      base?: Snapshot,
    ) {
      const data = encodeFunctionData({
        abi: ledgerTokenAbi,
        functionName: "transfer",
        args: [to, amount],
      });
      const gas = 200_000n;
      const localDeadline = Math.floor(Date.now() / 1000) + 300;
      const deadline = Math.min(localDeadline, approvalExpiry ?? localDeadline);
      return sign(signer, id, { to: token, data, gas }, deadline, base);
    },
    sign,
    signBatch,
    chainHash,
    snapshot,
    async spendable(address: Address, token: Address, blockHash: Hex) {
      const options = {
        address: token,
        abi: ledgerTokenAbi,
        args: [address],
        blockHash,
        requireCanonical: true,
      } as const;
      const [balance, frozen] = await Promise.all([
        client.readContract({ ...options, functionName: "balanceOf" }),
        client.readContract({ ...options, functionName: "getFrozenTokens" }),
      ]);
      return { balance, frozen };
    },
    async finalizedRequest(request: ForwardPayload, firstBlock: bigint) {
      const head = await client.getBlock({ blockTag: settlement.blockTag });
      const current = await chainHash(request.from, head.hash);
      if (current === request.prevChainHash)
        return head.timestamp > BigInt(request.deadline)
          ? {
              status: "expired" as const,
              blockNumber: head.number,
              blockHash: head.hash,
            }
          : undefined;
      for (
        let fromBlock = firstBlock;
        fromBlock <= head.number;
        fromBlock += recoverySpan
      ) {
        const end = fromBlock + recoverySpan - 1n;
        const logs = await client.getLogs({
          address: contracts.ledgerForwarder,
          event: forwardEvent,
          args: { signer: request.from, prevChainHash: request.prevChainHash },
          fromBlock,
          toBlock: end < head.number ? end : head.number,
          strict: true,
        });
        const consumed = logs.find(
          (log) => log.args.prevChainHash === request.prevChainHash,
        );
        if (!consumed) continue;
        if (
          (await client.getBlock({ blockNumber: consumed.blockNumber }))
            .hash !== consumed.blockHash
        )
          return;
        return {
          status: "consumed" as const,
          hash: consumed.transactionHash,
          blockHash: consumed.blockHash,
        };
      }
    },
    async execution(
      hash: Hex,
      request: ForwardPayload,
      beneficiary: Address,
      amount: bigint,
    ) {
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
            contracts.ledgerForwarder.toLowerCase() &&
          matchesForwardCall(transaction.input, request);
        const executions = parseEventLogs({
          abi: [forwardEvent],
          eventName: "ChainHashUpdated",
          logs: receipt.logs.filter(
            (log) =>
              log.address.toLowerCase() ===
              contracts.ledgerForwarder.toLowerCase(),
          ),
          strict: true,
        }).sort((a, b) => a.logIndex - b.logIndex);
        const index = executions.findIndex(
          ({ args }) =>
            args.signer.toLowerCase() === request.from.toLowerCase() &&
            args.prevChainHash === request.prevChainHash &&
            args.requestId === request.requestId &&
            args.chainHash ===
              hashForwardRequest(domain, {
                ...request,
                value: BigInt(request.value),
                gas: BigInt(request.gas),
              }),
        );
        const proof = executions[index];
        const prior = index > 0 ? executions[index - 1]?.logIndex : undefined;
        const transfers = parseEventLogs({
          abi: [transferEvent],
          eventName: "Transfer",
          logs: receipt.logs.filter(
            (log) => log.address.toLowerCase() === request.to.toLowerCase(),
          ),
          strict: true,
        });
        const logIndex = proof
          ? transfers.find(
              (log) =>
                log.logIndex < proof.logIndex &&
                (prior === undefined || log.logIndex > prior) &&
                log.args.from.toLowerCase() === request.from.toLowerCase() &&
                log.args.to.toLowerCase() === beneficiary.toLowerCase() &&
                log.args.value === amount,
            )?.logIndex
          : undefined;
        return { ...receipt, matches, executed: proof !== undefined, logIndex };
      } catch (error) {
        if (
          !(error instanceof TransactionReceiptNotFoundError) &&
          !(error instanceof TransactionNotFoundError)
        )
          throw error;
      }
    },
    async travelEvent(hash: Hex, proof: AttestationWire) {
      try {
        const receipt = await client.getTransactionReceipt({ hash });
        if (receipt.transactionHash !== hash || receipt.status !== "success")
          return false;
        const canonical = await client.getBlock({
          blockNumber: receipt.blockNumber,
        });
        if (
          canonical.hash !== receipt.blockHash ||
          canonical.timestamp > BigInt(proof.expiry)
        )
          return false;
        if (proof.exchange)
          return parseEventLogs({
            abi: [exchangeEvent],
            logs: receipt.logs.filter(
              (log) =>
                log.address.toLowerCase() ===
                contracts.exchangeExecutor.toLowerCase(),
            ),
            strict: true,
          }).some(
            ({ args }) =>
              args.orderHash === proof.refId &&
              args.payer === proof.originator &&
              args.recipient === proof.beneficiary &&
              args.tokenOut === proof.token &&
              args.amountOut === BigInt(proof.amount),
          );
        const transfers = parseEventLogs({
          abi: [transferEvent],
          logs: receipt.logs.filter(
            (log) => log.address.toLowerCase() === proof.token.toLowerCase(),
          ),
          strict: true,
        });
        const updates = parseEventLogs({
          abi: [forwardEvent],
          logs: receipt.logs.filter(
            (log) =>
              log.address.toLowerCase() ===
              contracts.ledgerForwarder.toLowerCase(),
          ),
          strict: true,
        });
        return transfers.some(
          ({ args, logIndex }) =>
            args.from === proof.originator &&
            args.to === proof.beneficiary &&
            args.value === BigInt(proof.amount) &&
            updates.some(
              (update) =>
                update.logIndex === logIndex + 1 &&
                update.args.signer === args.from &&
                transferRef(
                  update.args.requestId,
                  args.from,
                  args.to,
                  proof.token,
                  args.value,
                ) === proof.refId,
            ),
        );
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return false;
        throw error;
      }
    },
    async events(blockHash: Hex): Promise<IncomingTransfer[]> {
      const logs = await client.getLogs({
        address: [
          ...Object.values(tokens),
          contracts.exchangeExecutor,
          contracts.mockUsdc,
          contracts.ledgerForwarder,
        ],
        blockHash,
        events: [transferEvent, forwardEvent, exchangeEvent],
        strict: true,
      });
      const entries: IncomingTransfer[] = [];
      const latest = new Map<string, IncomingTransfer>();
      for (const log of logs.sort((a, b) => a.logIndex - b.logIndex)) {
        const identity = `${log.transactionHash}:${log.address.toLowerCase()}`;
        if (log.eventName === "Exchanged") {
          if (
            log.address.toLowerCase() !==
            contracts.exchangeExecutor.toLowerCase()
          )
            continue;
          const {
            orderHash,
            payer,
            recipient,
            tokenOut,
            inventory,
            amountOut,
          } = log.args;
          const entry = latest.get(
            `${log.transactionHash}:${tokenOut.toLowerCase()}`,
          );
          if (
            !entry ||
            entry.from !== inventory ||
            entry.to !== recipient ||
            entry.amount !== amountOut
          )
            throw Error("Exchange output log mismatch");
          if (payer !== recipient) {
            entry.from = payer;
            entry.refId = orderHash;
          }
          if (tokenOut === contracts.mockUsdc) entries.push(entry);
        } else if (log.eventName === "Transfer") {
          const entry = {
            from: log.args.from,
            to: log.args.to,
            amount: log.args.value,
            token: log.address,
            txHash: log.transactionHash,
            logIndex: log.logIndex,
          };
          if (log.address.toLowerCase() !== contracts.mockUsdc.toLowerCase())
            entries.push(entry);
          latest.set(identity, entry);
        } else if (
          log.address.toLowerCase() === contracts.ledgerForwarder.toLowerCase()
        ) {
          // Single transfers emit Transfer immediately before the signed request's ChainHashUpdated.
          const entry = entries.at(-1);
          if (
            entry &&
            !entry.refId &&
            entry.txHash === log.transactionHash &&
            entry.logIndex + 1 === log.logIndex &&
            entry.from === log.args.signer
          ) {
            entry.refId = transferRef(
              log.args.requestId,
              entry.from,
              entry.to,
              entry.token,
              entry.amount,
            );
          }
        }
      }
      return entries;
    },
  };
}
