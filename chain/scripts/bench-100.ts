import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { Agent, request } from "node:http";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type Abi,
  type Address,
  createPublicClient,
  createTestClient,
  encodeFunctionData,
  type Hex,
  http,
  keccak256,
  parseEther,
  toHex,
  walletActions,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import {
  ledgerForwarderAbi,
  ledgerTokenAbi,
} from "../../packages/abis/src/index.ts";
import { signForwardRequest } from "../../packages/shared/src/forward-request.ts";
import { signTravelRuleAttestation } from "../../packages/shared/src/travel-rule.ts";

export const tps = 100;
const seconds = 30;
export const count = tps * seconds;
const amount = 1_000_000n;
export const total = BigInt(count) * amount;
const key = () => privateKeyToAccount(generatePrivateKey());
export const recipient = key();
const signer = key();
export const accounts = Array.from({ length: 2 }, () => ({
  sender: key(),
  relayer: key(),
}));
const single = accounts.slice(0, 1);
const { relayer } = accounts[0];

export async function fixture(users = single) {
  const { abi, bytecode }: { abi: Abi; bytecode: { object: Hex } } = JSON.parse(
    await readFile(
      "contracts/out/TransferBenchmark.sol/TransferBenchmark.json",
      "utf8",
    ),
  );
  return {
    abi,
    bytecode: bytecode.object,
    args: [
      users.map(({ sender }) => sender.address),
      users.map(({ relayer }) => relayer.address),
      recipient.address,
      signer.address,
      total,
    ],
  };
}

export async function prepare(
  token: Address,
  compliance: Address,
  forwarder: Address,
  users = single,
) {
  const chainId = foundry.id;
  const deadline = Math.floor(Date.now() / 1000) + 600;
  const transactions = [];
  for (let i = 0; i < count; i++) {
    if (i % 25 === 0) await sleep(0);
    const index = i % users.length;
    const { sender, relayer } = users[index];
    const nonce = Math.floor(i / users.length);
    const attestation = {
      refId: toHex(i + 1, { size: 32 }),
      originator: sender.address,
      beneficiary: recipient.address,
      token,
      amount,
      originatorVaspId: 1,
      beneficiaryVaspId: 2,
      expiry: BigInt(deadline),
    };
    const approval = await signTravelRuleAttestation(
      signer,
      { chainId, verifyingContract: compliance },
      attestation,
    );
    const request = {
      from: sender.address,
      to: token,
      gas: 300_000n,
      value: 0n,
      deadline,
      nonce: BigInt(nonce),
      data: encodeFunctionData({
        abi: ledgerTokenAbi,
        functionName: "transferWithTravelRule",
        args: [recipient.address, amount, attestation, approval],
      }),
    };
    const signature = await signForwardRequest(
      sender,
      { chainId, verifyingContract: forwarder },
      request,
    );
    const raw = await relayer.signTransaction({
      chainId,
      type: "eip1559",
      nonce: nonce + (index === 0 ? 1 : 0),
      to: forwarder,
      gas: 500_000n,
      maxFeePerGas: 100_000_000_000n,
      maxPriorityFeePerGas: 1n,
      data: encodeFunctionData({
        abi: ledgerForwarderAbi,
        functionName: "execute",
        args: [{ ...request, signature }],
      }),
    });
    transactions.push({ raw, hash: keccak256(raw) });
  }
  return transactions;
}

export async function benchmark(url: string, raft = false) {
  const options = { chain: foundry, transport: http(url, { retryCount: 0 }) };
  const client = createPublicClient(options);
  const node = createTestClient({
    ...options,
    mode: "anvil",
    account: relayer,
  }).extend(walletActions);
  if (!raft)
    await node.setBalance({
      address: relayer.address,
      value: parseEther("1000"),
    });
  const users = raft ? accounts : single;
  const contract = await fixture(users);
  const deployment = await node.deployContract({
    ...contract,
    maxFeePerGas: 100_000_000_000n,
    maxPriorityFeePerGas: 1n,
    gas: 12_000_000n,
  });
  const { contractAddress, blockNumber, status } =
    await client.waitForTransactionReceipt({
      hash: deployment,
      pollingInterval: 100,
      timeout: 15000,
    });
  assert(
    status === "success" && contractAddress,
    "Benchmark deployment failed",
  );
  const addressOf = (functionName: string) =>
    client.readContract({
      address: contractAddress,
      abi: contract.abi,
      functionName,
    }) as Promise<Address>;
  const token = await addressOf("token");
  const transactions = await prepare(
    token,
    await addressOf("compliance"),
    await addressOf("forwarder"),
    users,
  );
  if (!raft) await node.setIntervalMining({ interval: 1 });

  const latencies: number[] = [];
  let gasUsed = 0n;
  let maxSendLag = 0;
  const start = performance.now();
  const due = (i: number) => start + (i * 1000) / tps;
  const stop = new AbortController();
  // 応答待ちで負荷が下がると、遅いノードほど待ち時間を過小評価してしまう。
  async function send() {
    if (raft) {
      // Multiple HTTP connections can reorder writes before admission. Queue on one connection without pacing the producer on replies.
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      const replies: Promise<void>[] = [];
      try {
        for (let i = 0; i < count; i += 5) {
          const batch = transactions.slice(i, i + 5);
          const deadline = due(i + batch.length - 1);
          const delay = deadline - performance.now();
          if (delay > 0) await sleep(delay, undefined, { signal: stop.signal });
          stop.signal.throwIfAborted();
          maxSendLag = Math.max(maxSendLag, performance.now() - deadline);
          const reply = new Promise<void>((resolve, reject) => {
            const req = request(
              url,
              {
                agent,
                method: "POST",
                headers: { "content-type": "application/json" },
                signal: stop.signal,
              },
              (res) => {
                let body = "";
                res.on("data", (part) => {
                  body += part;
                });
                res.on("error", reject);
                res.on("end", () => {
                  try {
                    const items = JSON.parse(body);
                    assert.equal(items.length, batch.length);
                    for (const [id, tx] of batch.entries())
                      assert.equal(
                        items[id].result,
                        tx.hash,
                        JSON.stringify(items[id].error),
                      );
                    resolve();
                  } catch (e) {
                    reject(e);
                  }
                });
              },
            );
            req.on("error", reject);
            req.end(
              JSON.stringify(
                batch.map(({ raw }, id) => ({
                  jsonrpc: "2.0",
                  id,
                  method: "eth_sendRawTransaction",
                  params: [raw],
                })),
              ),
            );
          });
          reply.catch((e) => stop.abort(e));
          replies.push(reply);
        }
        await Promise.all(replies);
      } finally {
        agent.destroy();
      }
      return;
    }
    await Promise.all(
      transactions.map(async ({ raw, hash }, i) => {
        const delay = due(i) - performance.now();
        if (delay > 0) await sleep(delay, undefined, { signal: stop.signal });
        maxSendLag = Math.max(maxSendLag, performance.now() - due(i));
        assert.equal(
          await client.sendRawTransaction({ serializedTransaction: raw }),
          hash,
        );
      }),
    );
  }
  async function observe() {
    let next = blockNumber + 1n;
    while (latencies.length < count) {
      await sleep(25, undefined, { signal: stop.signal });
      if (performance.now() > due(count) + 10_000) {
        throw new Error(
          `Only ${latencies.length}/${count} transactions included`,
        );
      }
      const head = await client.getBlockNumber({ cacheTime: 0 });
      while (next <= head) {
        const receipts = await client.getBlockReceipts({ blockNumber: next++ });
        const observed = performance.now();
        for (const receipt of receipts) {
          const i = latencies.length;
          assert.equal(
            receipt.transactionHash,
            transactions[i].hash,
            `Order mismatch at ${i}`,
          );
          assert.equal(receipt.status, "success", `Reverted at ${i}`);
          gasUsed += receipt.gasUsed;
          latencies.push(observed - due(i));
        }
      }
    }
  }
  try {
    await Promise.all([send(), observe()]);
    const elapsedMs = performance.now() - start;
    const balance = await client.readContract({
      address: token,
      abi: ledgerTokenAbi,
      functionName: "balanceOf",
      args: [recipient.address],
    });
    assert.equal(balance, total);
    latencies.sort((a, b) => a - b);
    const p99 = latencies[Math.ceil(count * 0.99) - 1];
    console.log({
      mode: raft ? "raft-rpc-finality" : "anvil-inclusion",
      targetTps: tps,
      included: latencies.length,
      elapsedMs: Math.round(elapsedMs),
      includedTps: Number(((count * 1000) / elapsedMs).toFixed(2)),
      maxSendLagMs: Math.ceil(maxSendLag),
      meanGasUsed: Number(gasUsed / BigInt(count)),
      over2s: latencies.filter((ms) => ms > 2000).length,
      p99Ms: Math.ceil(p99),
      maxMs: Math.ceil(latencies[count - 1]),
    });
    assert(maxSendLag <= 100, "Load generator fell behind by more than 100ms");
    assert(p99 <= 2000, "P99 inclusion latency exceeded 2 seconds");
  } finally {
    stop.abort();
  }
}

if (import.meta.main) {
  const anvil = spawn(
    "anvil",
    [
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--accounts",
      "0",
      "--order",
      "fifo",
      "--gas-limit",
      "60000000",
    ],
    { stdio: ["ignore", "pipe", "inherit"], timeout: 120_000 },
  );
  try {
    let url: string | undefined;
    for await (const line of createInterface({ input: anvil.stdout })) {
      const ready = /^Listening on (127\.0\.0\.1:\d+)/.exec(line);
      if (ready) {
        url = `http://${ready[1]}`;
        break;
      }
    }
    assert(url, "Anvil did not start");
    anvil.stdout.resume();
    await benchmark(url);
  } finally {
    anvil.kill();
  }
}
