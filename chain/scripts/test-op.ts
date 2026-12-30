import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";
import { Client } from "pg";
import {
  createPublicClient,
  createTestClient,
  encodeFunctionData,
  type Hex,
  http,
  pad,
  parseEther,
  zeroHash,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { kycRegistryAbi } from "../../packages/abis/src/index.ts";
import {
  calldata,
  intentRpc,
  requestId,
} from "../../packages/shared/src/intent.ts";
import {
  auditSource,
  sequencerSource,
} from "../../services/auditor/src/sources.ts";
import { indexerRpc } from "../../services/indexer/src/rpc.ts";
import { registryChain } from "../../services/vasp/src/chain.ts";
import { startNode } from "../execution/node.ts";
import { openSequencer } from "../execution/sequencer.ts";
import { checkRelay } from "./check-relay.ts";
import { deploy, finalizeOp, initialize } from "./op-deployment.ts";
import { withPostgres } from "./test-postgres.ts";

await withPostgres(async (databaseUrl) => {
  const base = await mkdtemp(join(tmpdir(), "ledgera-op-"));
  const dir = join(base, "op");
  const anvil = spawn(
    "anvil",
    ["--port", "0", "--host", "127.0.0.1", "--accounts", "0"],
    { stdio: ["ignore", "pipe", "inherit"], timeout: 60000 },
  );
  try {
    let upstream = "";
    for await (const line of createInterface({ input: anvil.stdout })) {
      const match = /^Listening on (127\.0\.0\.1:\d+)/.exec(line);
      if (match) {
        upstream = `http://${match[1]}`;
        break;
      }
    }
    assert(upstream);
    anvil.stdout.resume();
    const transport = http(upstream);
    const test = createTestClient({ mode: "anvil", transport });
    const l2 = createPublicClient({ transport, cacheTime: 0 });
    const adminKey = generatePrivateKey();
    const genesisHash = (await l2.getBlock({ blockNumber: 0n })).hash;
    const genesis = await initialize(dir, {
      chainId: 31337,
      adminKey,
      genesisHash,
    });
    const signer = privateKeyToAccount(
      (await readFile(join(dir, "receipt.key"), "utf8")) as Hex,
    );
    for (const address of [...genesis.relayers, signer.address])
      await test.setBalance({ address, value: parseEther("2") });
    const admin = "0x4200000000000000000000000000000000000018";
    for (const [address, name] of [
      [genesis.registry, "RegistryPredeploy"],
      [admin, "ProxyAdminFixture"],
      ["0x420000000000000000000000000000000000000F", "FeeOracleFixture"],
    ] as const) {
      const code = JSON.parse(
        await readFile(`contracts/out/OpBootstrap.sol/${name}.json`, "utf8"),
      ).deployedBytecode.object;
      await test.setCode({ address, bytecode: code });
    }
    await test.setStorageAt({
      address: admin,
      index: zeroHash,
      value: pad(privateKeyToAccount(adminKey).address),
    });
    const deployment = await deploy(dir, upstream, adminKey);
    assert(deployment.receiptLog);
    await assert.rejects(readFile(join(dir, "deployments.json")), {
      code: "ENOENT",
    });
    await test.mine({ blocks: 128 });
    await assert.rejects(
      finalizeOp(dir, upstream, { ...deployment, bootstrapHash: zeroHash }),
      /reorganized/,
    );
    await finalizeOp(dir, upstream, deployment);
    await finalizeOp(dir, upstream, deployment, true);
    const options = {
      ...genesis,
      port: 0,

      op: {
        url: upstream,
        genesis: genesisHash,
        receiptLog: deployment.receiptLog,
        start: deployment.auditStartBlock,
      },
    };
    let instance = await startNode(
      databaseUrl,
      genesis.relayers,
      signer,
      options,
    );
    const url = `http://127.0.0.1:${instance.port}`;
    try {
      for (let i = 0; i < 50 && !instance.writable(); i++) await sleep(100);
      assert(instance.writable());
      await assert.rejects(
        startNode(databaseUrl, genesis.relayers, signer, options),
        /journal already in use/,
      );
      const roles = parseEnv(await readFile(join(dir, "roles.env"), "utf8"));
      const invalid = await privateKeyToAccount(
        roles.ISSUER_PRIVATE_KEY as Hex,
      ).signTransaction({
        chainId: 31337,
        type: "eip1559",
        nonce: 0,
        to: genesis.registry,
        data: "0x01",
        gas: 21000n,
        maxFeePerGas: 5_000_000_000n,
        maxPriorityFeePerGas: 1n,
      });
      await assert.rejects(
        intentRpc(url)("eth_sendRawTransaction", invalid),
        /INVALID_TX/,
      );
      assert.equal(instance.node.entries.length, 0);
      const snapshot = await test.snapshot();
      const hash = await checkRelay(dir, url, deployment, instance);
      const call = intentRpc(url);
      const rpc = indexerRpc(url);
      const observed = await rpc.finality(await rpc.latest());
      assert(observed.finalized && observed.finalized.number < observed.unsafe);
      const settled = await call<{ status: Hex; blockNumber: Hex }>(
        "ledgera_waitForSettlement",
        hash,
        1000,
      );
      assert.equal(settled.status, "0x1");
      assert(Number(settled.blockNumber) > observed.finalized.number);
      assert.equal(await call("ledgera_waitForFinality", hash, 0), null);
      const signerA = privateKeyToAccount(
        roles.VASP_A_ADMIN_PRIVATE_KEY as Hex,
      );
      const { reader } = registryChain(deployment, url, signerA, 1);
      const update = {
        signer: signerA,
        to: deployment.contracts.kycRegistry,
        gas: 100000n,
        data: encodeFunctionData({
          abi: kycRegistryAbi,
          functionName: "setVaspEndpoint",
          args: ["http://vasp-a:8621"],
        }),
      };
      const batch = await reader.signBatch(
        requestId(),
        [update, update],
        Math.floor(Date.now() / 1000) + 120,
      );
      assert.notEqual(batch.requests[0].prevChainHash, zeroHash);
      await l2.call({
        account: deployment.relay.gateway,
        to: deployment.contracts.ledgerForwarder,
        data: calldata(batch.requests),
      });
      for (let i = 0; i < 50 && instance.node.pending(); i++) await sleep(100);
      assert.equal(instance.node.pending(), 0);
      const { entries, book } = instance.node;
      instance.close();
      await instance.done;
      await assert.rejects(
        startNode(databaseUrl, genesis.relayers, signer, {
          ...options,
          relay: { ...options.relay, salt: zeroHash },
        }),
        /genesis mismatch/,
      );
      instance = await startNode(databaseUrl, genesis.relayers, signer, {
        ...options,
        port: instance.port,
      });
      assert.deepEqual(instance.node.entries, entries);
      assert.deepEqual(instance.node.book.records, book.records);
      for (let i = 0; i < 50 && !instance.writable(); i++) await sleep(100);
      assert(instance.writable());
      assert.equal(instance.node.pending(), 0);
      await test.revert({ id: snapshot });
      const receipt = await l2.waitForTransactionReceipt({
        hash,
        pollingInterval: 100,
        timeout: 6000,
      });
      assert.equal(receipt.status, "success");
      for (
        let i = 0;
        i < 140 && !(await rpc.headerCommitments(await rpc.latest(), 1)).length;
        i++
      )
        await sleep(100);
      await test.mine({ blocks: 128 });
      const final = await call<{ blockHash: Hex }>(
        "ledgera_waitForFinality",
        hash,
        1000,
      );
      assert.equal(final.blockHash, receipt.blockHash);
      const audit = auditSource(deployment, url);
      const rows = await sequencerSource(url).page(
        1n,
        AbortSignal.timeout(5000),
      );
      assert.equal(rows.length, 1);
      const blocks = await audit.blocks(
        BigInt(deployment.auditStartBlock),
        await audit.tip(),
      );
      assert.equal(
        blocks.flatMap((block) => block.commitments)[0]?.headHash,
        rows[0].entryHash,
      );
      assert.equal(
        (await rpc.block(receipt.blockNumber)).transactions[0].hash,
        hash,
      );

      const pending = [...instance.node.book.states.values()].find(
        (state) => !state.result,
      );
      assert(pending);
      const { intentHash } = pending.ack;
      const beforeExpiry = await test.snapshot();
      await test.increaseTime({ seconds: 180 });
      await test.mine({ blocks: 1 });
      const expiry = await l2.getBlock();
      await call("ledgera_expireIntent", { intentHash });
      const records = instance.node.book.records;
      instance.close();
      await instance.done;
      // ポーリングとの競合でテストが偶然通らないよう、pump の実行時点を固定する。
      const admission = await openSequencer(
        databaseUrl,
        genesis.relayers,
        signer,
        options,
      );
      try {
        await admission.pump();
        assert(!admission.evidenceConflict());
        await test.revert({ id: beforeExpiry });
        await assert.rejects(
          admission.changeIntent("ledgera_expireIntent", { intentHash }),
          /INTENT_EVIDENCE_CONFLICT/,
        );
        assert.equal(admission.evidenceConflict(), expiry.hash);
      } finally {
        await admission.close();
      }
      instance = await startNode(databaseUrl, genesis.relayers, signer, {
        ...options,
        port: instance.port,
      });
      for (let i = 0; i < 50 && !instance.node.evidenceConflict(); i++)
        await sleep(100);
      assert.equal(instance.node.evidenceConflict(), expiry.hash);
      assert(!instance.writable());
      await assert.rejects(
        call("ledgera_expireIntent", { intentHash }),
        /Admission unavailable/,
      );
      const log = await call<{ entries: unknown[] }>("ledgera_getIntentLog");
      assert.deepEqual(log.entries, records);
    } finally {
      instance.close();
      await instance.done;
    }

    const db = new Client({ connectionString: databaseUrl });
    await db.connect();
    try {
      await db.query("DELETE FROM admission.journal WHERE position = 1");
      await assert.rejects(
        startNode(databaseUrl, genesis.relayers, signer, options),
        /Non-contiguous journal/,
      );
      await db.query("DELETE FROM admission.journal WHERE position > 0");
      await assert.rejects(
        startNode(databaseUrl, genesis.relayers, signer, options),
        /Lost OP receipt history/,
      );
    } finally {
      await db.end();
    }
    console.log(
      "OP adapter: bootstrap, relay, PostgreSQL restart, reorg replay, finality and journal integrity passed",
    );
  } finally {
    anvil.kill();
    await rm(base, { recursive: true, force: true });
  }
});
