import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";
import {
  createPublicClient,
  createTestClient,
  encodeFunctionData,
  getAddress,
  type Hex,
  http,
  keccak256,
  parseEther,
  zeroHash,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { kycRegistryAbi } from "../../packages/abis/src/index.ts";
import {
  forwardId,
  signForwardRequest,
} from "../../packages/shared/src/forward-request.ts";
import {
  calldata,
  digest,
  type IntentState,
  intentRpc,
  payloadHash,
  requestId,
  sign,
  validateCalls,
} from "../../packages/shared/src/intent.ts";
import { audit } from "../../services/auditor/src/checks.ts";
import {
  auditSource,
  sequencerSource,
} from "../../services/auditor/src/sources.ts";
import { indexerRpc } from "../../services/indexer/src/rpc.ts";
import { startNode } from "../execution/node.ts";
import { publishOnce, reconstruct, scanL1 } from "../execution/publication.ts";
import { withCluster } from "../execution/raft.ts";
import { openSequencer } from "../execution/sequencer.ts";
import { deploy, initialize } from "./raft-bootstrap.ts";

await withCluster(async (cluster) => {
  const base = await mkdtemp(join(tmpdir(), "ledgera-bootstrap-"));
  const dir = join(base, "test");
  const genesis = await initialize(dir);
  const signer = privateKeyToAccount(
    (await readFile(join(dir, "receipt.key"), "utf8")) as Hex,
  );
  const instance = await startNode(
    await cluster.leader(),
    genesis.relayers,
    signer,
    { ...genesis, dataDir: join(dir, "db"), port: 0 },
  );
  const url = `http://127.0.0.1:${instance.port}`;
  try {
    for (let i = 0; i < 50 && !instance.leader(); i++) await sleep(100);
    assert(instance.leader());
    const deployment = await deploy(dir, url);
    const env = parseEnv(await readFile(join(dir, "roles.env"), "utf8"));
    const admin = privateKeyToAccount(env.VASP_A_ADMIN_PRIVATE_KEY as Hex);
    const gateway = privateKeyToAccount(env.GATEWAY_PRIVATE_KEY as Hex);
    const order = privateKeyToAccount(env.VASP_A_ORDER_PRIVATE_KEY as Hex);
    const { ledgerForwarder, kycRegistry } = deployment.contracts;
    const treasury = getAddress(env.VASP_A_TREASURY_ADDRESS ?? "");
    const call = intentRpc(url);
    const id = requestId();
    const message = {
      from: admin.address,
      to: kycRegistry,
      value: 0n,
      gas: 200000n,
      prevChainHash: zeroHash,
      requestId: forwardId(id),
      deadline: Math.floor(Date.now() / 1000) + 120,
      data: encodeFunctionData({
        abi: kycRegistryAbi,
        functionName: "registerAccount",
        args: [treasury, 2, 0n],
      }),
    };
    const signature = await signForwardRequest(
      admin,
      { chainId: deployment.chainId, verifyingContract: ledgerForwarder },
      message,
    );
    const payload = {
      from: message.from,
      prevChainHash: message.prevChainHash,
      requestId: message.requestId,
      to: message.to,
      deadline: message.deadline,
      gas: String(message.gas),
      value: "0",
      data: message.data,
      signature,
    };
    const input = calldata(payload);
    const intent = {
      vaspId: 1,
      requestId: id,
      sender: admin.address,
      deadline: message.deadline,
      payloadHash: payloadHash(input),
    };
    async function register(row: typeof intent) {
      const intentHash = digest(deployment, "RelayRequest", row);
      const proof = {
        intent: row,
        intentHash,
        signature: await sign(order, intentHash),
        ackSignature: await sign(
          gateway,
          digest(deployment, "GatewayAck", { intentHash }),
        ),
      };
      await call("ledgera_ackIntent", proof);
      await call("ledgera_ackIntent", proof);
      return intentHash;
    }
    const first = await register({
      ...intent,
      requestId: requestId(),
      payloadHash: zeroHash,
    });
    const intentHash = await register(intent);
    const { gas } = await validateCalls(deployment, {
      intent,
      input,
    });
    const rawTx = await gateway.signTransaction({
      to: ledgerForwarder,
      data: input,
      chainId: deployment.chainId,
      type: "eip1559",
      gas: BigInt(gas),
      nonce: 0,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
    });
    await assert.rejects(
      call("eth_sendRawTransaction", rawTx),
      /INTENT_REQUIRED/,
    );
    const forwarded = { txHash: keccak256(rawTx) };
    const submit = {
      intentHash,
      rawTx,
      signature: await sign(
        gateway,
        digest(deployment, "GatewaySubmission", { intentHash, ...forwarded }),
      ),
    };
    await assert.rejects(
      call("ledgera_submitIntent", { ...submit, firstNonce: "1" }),
      /INVALID_INTENT/,
    );
    const accepted = await call<IntentState>("ledgera_submitIntent", submit);
    assert.equal(accepted.result?.kind, "accepted");
    assert.equal(instance.node.book?.states.get(first)?.result, undefined);
    assert.deepEqual(await call("ledgera_submitIntent", submit), accepted);
    const rpc = createPublicClient({ transport: http(url), cacheTime: 0 });
    assert.equal(
      (
        await rpc.waitForTransactionReceipt({
          hash: forwarded.txHash,
          pollingInterval: 100,
          timeout: 5000,
        })
      ).status,
      "success",
    );
    assert.equal(
      await rpc.readContract({
        address: kycRegistry,
        abi: kycRegistryAbi,
        functionName: "vaspOf",
        args: [treasury],
      }),
      1,
    );
    assert.equal(await rpc.getBalance({ address: admin.address }), 0n);
    assert.equal(
      instance.node.book?.records.filter((r) => r.event.kind === "denied")
        .length,
      0,
    );
    console.log(
      "Independent relay requests, payload validation and admin forwarding passed",
    );
    const source = auditSource(deployment, url);
    const policy = await source.policy();
    const entries = await sequencerSource(url).page(
      1n,
      AbortSignal.timeout(5000),
    );
    assert(entries.length > 25);
    const tip = await source.tip();
    const blocks = await source.blocks(1n, tip);
    const result = await audit(
      entries,
      blocks,
      1n,
      { ...policy, inclusionDeadlineMs: 10000n, timeToleranceMs: 1000n },
      source.readSender,
    );
    assert.deepEqual(result.violations, []);
    const indexer = indexerRpc(url);
    for (const block of blocks)
      assert.equal((await indexer.block(block.number)).hash, block.hash);
    assert.equal((await indexer.header(tip)).hash, await source.blockHash(tip));
    const [commitment] = await indexer.headerCommitments(tip, 1);
    assert.equal(commitment.args.headHash, entries.at(-1)?.entryHash);
    assert.equal(
      commitment.blockHash,
      await source.blockHash(BigInt(commitment.blockNumber)),
    );
    console.log("Bootstrap, receipt audit and Indexer verification passed");
    const anvil = spawn(
      "anvil",
      ["--port", "0", "--host", "127.0.0.1", "--accounts", "0"],
      { stdio: ["ignore", "pipe", "inherit"], timeout: 60000 },
    );
    try {
      let l1: string | undefined;
      for await (const line of createInterface({ input: anvil.stdout })) {
        const found = /^Listening on (127\.0\.0\.1:\d+)/.exec(line);
        if (found) {
          l1 = `http://${found[1]}`;
          break;
        }
      }
      assert(l1);
      anvil.stdout.resume();
      const test = createTestClient({ mode: "anvil", transport: http(l1) });
      const key = generatePrivateKey(),
        address = privateKeyToAccount(key).address;
      await test.setBalance({ address, value: parseEther("10") });
      const id = await test.snapshot();
      const frames = Number(tip) + 1;
      const sent = await publishOnce(l1, url, key, 0n, 31337, frames);
      assert(sent.frames >= Number(tip));
      const original = await scanL1(l1, address, 0n);
      const rebuilt = await reconstruct(genesis, original.batches);
      assert(
        rebuilt &&
          rebuilt.hash ===
            instance.node.blocks[Number(rebuilt.header.number)].hash,
      );
      await test.revert({ id });
      assert.equal((await scanL1(l1, address, 0n)).inputs.length, 0);
      await publishOnce(l1, url, key, 0n, 31337, sent.frames);
      const replay = await scanL1(l1, address, 0n);
      assert.deepEqual(replay.inputs, original.inputs);
      replay.batches.flatMap((b) => b.admissions)[0].receivedAtMs++;
      await assert.rejects(reconstruct(genesis, replay.batches));
      console.log(
        "Calldata reconstruction, L1 rollback, republication and tamper rejection passed",
        sent,
      );
    } finally {
      anvil.kill();
    }
  } finally {
    instance.close();
    await instance.done;
    await rm(base, { recursive: true, force: true });
  }
});

await withCluster(async (cluster) => {
  const dir = await mkdtemp(join(tmpdir(), "ledgera-snapshot-"));
  const signer = privateKeyToAccount(generatePrivateKey());
  const sender = privateKeyToAccount(generatePrivateKey());
  const endpoint = await cluster.leader();
  const open = () =>
    openSequencer(endpoint, [sender.address], signer, {
      gasLimit: 40000,
      dataDir: dir,
    });
  let node = await open();
  try {
    const tx = async (nonce: number, data: Hex = "0x") => ({
      receivedAtMs: Date.now(),
      raw: await sender.signTransaction({
        chainId: 31337,
        nonce,
        type: "eip1559",
        to: signer.address,
        value: 1n,
        gas: 21000n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        data,
      }),
    });
    const [first, second] = await node.admit([await tx(0), await tx(1)]);
    const balance = async () =>
      (
        await node.pendingRead<{ balance: Hex }>({
          kind: "account",
          address: signer.address,
        })
      ).balance;
    assert.equal(await balance(), "0x2");
    assert.equal(await balance(), "0x2");
    assert.equal((await node.account(signer.address)).balance, "0x0");
    assert.equal(node.entries.length, 2);
    assert.deepEqual((await node.seal(1)).transactions, [first.txHash]);
    assert.equal(node.pending(), 1);
    node.close();
    node = await open();
    assert.equal(await balance(), "0x2");
    assert.equal((await node.account(signer.address)).balance, "0x1");
    assert.deepEqual((await node.seal(2)).transactions, [second.txHash]);
    const [invalid] = await node.admit([await tx(2, "0x01")]);
    assert.equal(await balance(), "0x2");
    const rejected = await node.seal(3);
    assert.deepEqual(rejected.excluded, [
      { hash: invalid.txHash, reason: "INVALID_TX" },
    ]);
    assert.equal(rejected.header.extraData, invalid.entryHash);
    await node.admit([await tx(2)]);
    for (let i = 4; i <= 101; i++) await node.seal(i);
    const hash = node.finalized()?.hash;
    node.close();
    node = await open();
    assert.equal(node.finalized()?.hash, hash);
    assert.equal((await node.account(signer.address, 3)).balance, "0x2");
    assert.equal((await node.account(signer.address, 100)).balance, "0x3");
    assert.equal((await node.account(sender.address)).nonce, 3);
    console.log(
      "Gas-bound FIFO, invalid exclusion, nonce reuse and snapshot recovery passed",
    );
  } finally {
    node.close();
    await rm(dir, { recursive: true, force: true });
  }
});
