import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type Address,
  encodeDeployData,
  encodeFunctionData,
  getContractAddress,
  type Hex,
  parseAbi,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { managedCurrencyAbi } from "../../packages/abis/src/index.ts";
import { withCluster } from "../execution/raft.ts";
import { openSequencer, type Submission } from "../execution/sequencer.ts";
import {
  accounts,
  count,
  fixture,
  prepare,
  recipient,
  total,
  tps,
} from "./bench-100.ts";

type Node = Awaited<ReturnType<typeof openSequencer>>;
const signer = privateKeyToAccount(generatePrivateKey());
const { relayer } = accounts[0];
const relayers = accounts.map(({ relayer }) => relayer.address);
const now = () => Math.floor(Date.now() / 1000);
const transaction = (nonce: number, data: Hex, to?: Address) =>
  relayer.signTransaction({
    type: "eip1559",
    chainId: 31337,
    nonce,
    data,
    to,
    gas: 12_000_000n,
    maxFeePerGas: 100_000_000_000n,
    maxPriorityFeePerGas: 1n,
  });

async function deploy(node: Node) {
  const raw = await transaction(0, encodeDeployData(await fixture(accounts)));
  await node.admit([{ raw, receivedAtMs: Date.now() }]);
  const deployment = await node.seal(now());
  assert.deepEqual(deployment.success, [true]);
  const address = getContractAddress({ from: relayer.address, nonce: 0n });
  const addressOf = async (functionName: string): Promise<Address> => {
    const data = encodeFunctionData({
      abi: parseAbi([`function ${functionName}() view returns (address)`]),
      functionName,
    });
    return `0x${(await node.call(address, data)).slice(-40)}`;
  };
  const token = await addressOf("token");
  const transfers = await prepare(
    token,
    await addressOf("compliance"),
    await addressOf("forwarder"),
    accounts,
  );
  return { token, transfers };
}

async function measure(
  node: Node,
  transfers: Awaited<ReturnType<typeof prepare>>,
) {
  const start = performance.now();
  const epoch = now();
  const due = (i: number) => start + (i * 1000) / tps;
  const latencies: number[] = [];
  const commits: Promise<void>[] = [];
  const stop = new AbortController();
  function track(commit: Promise<void>) {
    commit.catch((error) => stop.abort(error));
    commits.push(commit);
  }
  let gasUsed = 0;
  let maxLag = 0;
  let batch: Submission[] = [];
  // Keep injecting work at the offered rate, including while the previous block commits.
  for (let i = 0; i <= count; i++) {
    const delay = due(i) - performance.now();
    if (delay > 0) await sleep(delay);
    stop.signal.throwIfAborted();
    maxLag = Math.max(maxLag, performance.now() - due(i));
    if (i > 0 && i % tps === 0) {
      const block = node.seal(epoch + i / tps).then(({ success, header }) => {
        const at = performance.now();
        assert.equal(success.length, tps);
        assert(
          success.every(Boolean),
          `Transfer failed in block ${header.number}`,
        );
        gasUsed += Number(header.gasUsed);
        for (let j = i - tps; j < i; j++) latencies.push(at - due(j));
      });
      track(block);
    }
    if (i === count) break;
    batch.push({ raw: transfers[i].raw, receivedAtMs: Date.now() });
    if (batch.length === 5) {
      const first = i + 1 - batch.length;
      const committed = node.admit(batch).then((entries) => {
        for (const [offset, receipt] of entries.entries()) {
          assert.equal(receipt.seq, first + offset + 2);
          assert.equal(receipt.txHash, transfers[first + offset].hash);
        }
      });
      track(committed);
      batch = [];
    }
  }
  await Promise.all(commits);
  const elapsedMs = performance.now() - start;
  assert.equal(latencies.length, count);
  latencies.sort((a, b) => a - b);
  const p99 = latencies[Math.ceil(count * 0.99) - 1];
  console.log({
    mode: "reth-etcd-finality",
    targetTps: tps,
    finalized: count,
    elapsedMs: Math.round(elapsedMs),
    finalizedTps: Number(((count * 1000) / elapsedMs).toFixed(2)),
    maxSendLagMs: Math.ceil(maxLag),
    meanGasUsed: Math.round(gasUsed / count),
    over2s: latencies.filter((ms) => ms > 2000).length,
    p99Ms: Math.ceil(p99),
    maxMs: Math.ceil(latencies[count - 1]),
  });
  assert(maxLag <= 100, "Load generator fell behind by more than 100ms");
  assert(p99 <= 2000, "P99 finalization exceeded 2 seconds");
}

await withCluster(async (cluster) => {
  const first = await cluster.leader();
  let node = await openSequencer(first, relayers, signer);
  try {
    const { token, transfers } = await deploy(node);
    await measure(node, transfers);
    const balance = async () =>
      BigInt(
        await node.call(
          token,
          encodeFunctionData({
            abi: managedCurrencyAbi,
            functionName: "balanceOf",
            args: [recipient.address],
          }),
        ),
      );
    assert.equal(await balance(), total);
    const checkpoint = node.finalized();
    assert(checkpoint);
    const nonce = count / accounts.length + 1;
    const raw = await transaction(nonce, "0xffffffff", token);
    const [pending] = await node.admit([{ raw, receivedAtMs: Date.now() }]);
    node.close();
    await cluster.stop(first);
    const second = await cluster.leader();
    node = await openSequencer(cluster.follower(second), relayers, signer);
    assert.deepEqual(node.finalized(), checkpoint);
    assert.equal(await balance(), total);
    const recovered = await node.seal(Number(checkpoint.header.timestamp) + 1);
    assert.equal(recovered.header.extraData, pending.entryHash);
    assert.deepEqual(recovered.success, [false]);
    assert.equal(await balance(), total);
    console.log(
      "Leader loss: committed blocks replayed and pending receipt recovered",
    );

    const next = await transaction(nonce + 1, "0x", recipient.address);
    await node.admit([{ raw: next, receivedAtMs: Date.now() }]);
    await cluster.stop(second);
    await assert.rejects(
      node.seal(Number(recovered.header.timestamp) + 1),
      /timeout|timed out|no leader/i,
    );
    assert.deepEqual(node.finalized(), recovered);
    console.log("Quorum loss: no uncommitted block finalized");
  } finally {
    node.close();
  }
});
