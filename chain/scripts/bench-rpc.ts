import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createPublicClient, getContractAddress, http, keccak256 } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { dataCost, encodeBatch } from "../execution/publication.ts";
import { withCluster } from "../execution/raft.ts";
import { accounts, benchmark, count } from "./bench-100.ts";

const key = generatePrivateKey();
const denied = privateKeyToAccount(generatePrivateKey());
const { relayer } = accounts[0];
const contract = getContractAddress({ from: relayer.address, nonce: 0n });
const registry = getContractAddress({ from: contract, nonce: 2n });
const relayers = [...accounts.map((a) => a.relayer.address), denied.address];
async function launch(dir: string, endpoint: string, i: number) {
  const child = fork(new URL("../execution/node.ts", import.meta.url), [], {
    env: {
      PORT: "0",
      GENESIS_FILE: join(dir, "genesis.json"),
      RECEIPT_KEY_FILE: join(dir, "receipt.key"),
      DATA_DIR: join(dir, String(i)),
      ETCD_URL: endpoint,
      LEDGERA_EXECUTION_BIN: process.env.LEDGERA_EXECUTION_BIN,
    },
  });
  const closed = once(child, "exit");
  try {
    const [port] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(90000) }),
      closed.then(() => {
        throw new Error("Node exited during startup");
      }),
    ]);
    const url = `http://127.0.0.1:${port}`;
    const client = createPublicClient({
      transport: http(url, { retryCount: 0 }),
      cacheTime: 0,
    });
    return {
      url,
      client,
      async close() {
        child.kill();
        await closed;
      },
      leader: async () =>
        child.exitCode === null &&
        child.signalCode === null &&
        (await fetch(`${url}/leader`)).ok,
    };
  } catch (error) {
    child.kill();
    throw error;
  }
}
const nodes: Awaited<ReturnType<typeof launch>>[] = [];
async function leader() {
  for (let i = 0; i < 160; i++) {
    const active = await Promise.all(nodes.map((n) => n.leader()));
    assert(active.filter(Boolean).length <= 1);
    if (active.includes(true)) return nodes[active.indexOf(true)];
    await sleep(100);
  }
  throw new Error("No leader");
}
await withCluster(async (cluster) => {
  const dir = await mkdtemp(join(tmpdir(), "ledgera-mdbx-"));
  try {
    const endpoint = await cluster.leader();
    const endpoints = [
      endpoint,
      ...cluster.members().filter((e) => e !== endpoint),
    ];
    await writeFile(join(dir, "receipt.key"), key, { mode: 0o600 });
    await writeFile(
      join(dir, "genesis.json"),
      JSON.stringify({
        chainId: 31337,
        gasLimit: 60000000,
        relayers,
        registry,
        receiptSigner: privateKeyToAccount(key).address,
      }),
    );
    for (let i = 0; i < 3; i++) nodes.push(await launch(dir, endpoints[i], i));
    const first = await leader();
    await benchmark(first.url, true);
    const { client } = first;
    const last = await client.getBlock({
      blockTag: "finalized",
      includeTransactions: true,
    });
    const head = await (await fetch(`${first.url}/v1/log/head`)).json();
    assert.equal(last.extraData, head.entryHash);
    assert.equal(Number(head.seq), count + 1);
    assert.equal(
      await client.getCode({ address: registry, blockNumber: 0n }),
      undefined,
    );
    assert(await client.getCode({ address: registry }));
    assert(
      (
        await client.getLogs({
          fromBlock: last.number - 2n,
          toBlock: last.number,
        })
      ).length > 0,
    );
    const sample = await (
      await fetch(first.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "ledgera_getBatch",
          params: [`0x${(last.number - 2n).toString(16)}`],
        }),
      })
    ).json();
    const frames = encodeBatch(sample.result);
    console.log("Calldata sample", {
      transactions: sample.result.admissions.length,
      frames: frames.length,
      ...dataCost(frames),
    });
    const transfer = {
      chainId: 31337,
      type: "eip1559",
      gas: 21000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
      to: relayer.address,
    } as const;
    assert(
      (await client.estimateGas({
        account: relayer.address,
        to: relayer.address,
      })) >= 21000n,
    );
    await assert.rejects(
      client.sendRawTransaction({
        serializedTransaction: await denied.signTransaction({
          ...transfer,
          nonce: 0,
        }),
      }),
      /SENDER_NOT_ALLOWED/,
    );
    const nonce = await client.getTransactionCount({
      address: relayer.address,
      blockTag: "pending",
    });
    assert.equal(nonce, count / 2 + 1);
    const raw = await relayer.signTransaction({ ...transfer, nonce });
    while (Date.now() % 1000 > 500) await sleep(20);
    const hash = await client.sendRawTransaction({
      serializedTransaction: raw,
    });
    assert.equal(hash, keccak256(raw));
    assert.equal(
      (await (await fetch(`${first.url}/health`)).json()).pending,
      1,
    );
    await first.close();
    await cluster.stop(endpoints[nodes.indexOf(first)]);
    const second = await leader();
    const receipt = await second.client.waitForTransactionReceipt({
      hash,
      pollingInterval: 100,
      timeout: 5000,
    });
    assert.equal(receipt.status, "success");
    await assert.rejects(
      second.client.sendRawTransaction({ serializedTransaction: raw }),
      /DUPLICATE_TX/,
    );
    const index = nodes.indexOf(first);
    const restarted = await launch(dir, await cluster.leader(), index);
    nodes[index] = restarted;
    assert.equal(
      (await restarted.client.getBlock({ blockNumber: receipt.blockNumber }))
        .hash,
      receipt.blockHash,
    );
    assert.equal(
      Number((await (await fetch(`${restarted.url}/v1/log/head`)).json()).seq),
      count + 2,
    );
    console.log(
      "RPC: KYC, historical state, leader failover, pending FIFO, duplicate rejection and MDBX restart passed",
    );
  } finally {
    await Promise.all(nodes.map((n) => n.close()));
    await rm(dir, { recursive: true, force: true });
  }
});
