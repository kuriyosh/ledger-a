import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createPublicClient,
  type Hex,
  http,
  pad,
  parseEther,
  toHex,
  zeroHash,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { intentRpc } from "../../packages/shared/src/intent.ts";
import { preflight } from "../../packages/shared/src/revert.ts";
import { auditSource } from "../../services/auditor/src/sources.ts";
import { indexerRpc } from "../../services/indexer/src/rpc.ts";
import { startNode } from "../execution/node.ts";
import { withCluster } from "../execution/raft.ts";
import { checkRelay } from "./check-relay.ts";
import { deploy, finalizeOp, initialize } from "./raft-bootstrap.ts";

const docker = (...args: string[]) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    maxBuffer: 32 << 20,
  }).trim();
const image = process.env.OP_RETH_IMAGE;
assert(image && process.env.OPTIMISM_FORK_COMMIT);
assert.equal(
  docker(
    "image",
    "inspect",
    "--format",
    '{{index .Config.Labels "org.opencontainers.image.revision"}}',
    image,
  ),
  process.env.OPTIMISM_FORK_COMMIT,
);
const spec = (chain: string) =>
  JSON.parse(
    docker(
      "run",
      "--rm",
      "--network",
      "none",
      image,
      "dump-genesis",
      "--chain",
      chain,
      "-q",
    ),
  );
const base = await mkdtemp(join(tmpdir(), "ledger-op-reth-"));
const dir = join(base, "op");
let container: string | undefined;
try {
  const adminKey = generatePrivateKey();
  const genesis = await initialize(dir, {
    adminKey,
    chainId: 31337,
    genesisHash: zeroHash,
  });
  const signer = privateKeyToAccount(
    (await readFile(join(dir, "receipt.key"), "utf8")) as Hex,
  );
  const chain = spec("dev");
  chain.config = spec("optimism-sepolia").config;
  chain.config.chainId = genesis.chainId;
  for (const key of Object.keys(chain.config))
    if (key.endsWith("Time")) chain.config[key] = 0;
  chain.alloc = {};
  const unregistered = privateKeyToAccount(generatePrivateKey());
  chain.alloc[unregistered.address] = { balance: toHex(parseEther("1")) };
  for (const address of [...genesis.relayers, signer.address])
    chain.alloc[address] = { balance: toHex(parseEther("2")) };
  const proxy = "0x4200000000000000000000000000000000000018";
  for (const [address, name] of [
    [genesis.registry, "RegistryPredeploy"],
    [proxy, "ProxyAdminFixture"],
    ["0x420000000000000000000000000000000000000F", "FeeOracleFixture"],
  ]) {
    const code = JSON.parse(
      await readFile(`contracts/out/OpBootstrap.sol/${name}.json`, "utf8"),
    ).deployedBytecode.object;
    chain.alloc[address] = { balance: "0x0", code };
  }
  chain.alloc[proxy].storage = { [zeroHash]: pad(genesis.relayers[0]) };
  const file = join(base, "chain.json");
  await writeFile(file, JSON.stringify(chain));
  container = docker(
    "run",
    "-d",
    "--rm",
    "-v",
    `${file}:/chain.json:ro`,
    "-p",
    "127.0.0.1::8545",
    image,
    "node",
    "--chain=/chain.json",
    "--datadir=/tmp/ledger",
    "--disable-discovery",
    "--no-persist-peers",
    "--dev",
    "--dev.block-time=1s",
    "--dev.finality-depth=3",
    "--http",
    "--http.addr=0.0.0.0",
    "--http.api=eth,net,web3,txpool",
  );
  const upstream = `http://${docker("port", container, "8545/tcp")}`;
  const l2 = createPublicClient({ transport: http(upstream), cacheTime: 0 });
  assert.equal(await l2.getChainId(), genesis.chainId);
  const genesisHash = (await l2.getBlock({ blockNumber: 0n })).hash;
  genesis.opGenesis = genesisHash;
  await writeFile(join(dir, "genesis.json"), JSON.stringify(genesis));
  const deployment = await deploy(dir, upstream, adminKey);
  await finalizeOp(dir, upstream, deployment);
  const raw = await unregistered.signTransaction({
    type: "eip1559",
    to: genesis.relayers[0],
    chainId: genesis.chainId,
    nonce: 0,
    gas: 21000n,
    maxFeePerGas: 5000000000n,
    maxPriorityFeePerGas: 1n,
  });
  await assert.rejects(
    l2.sendRawTransaction({ serializedTransaction: raw }),
    /kyc|unregistered|ineligible|not active|not allowed/i,
  );
  const receiptLog = deployment.receiptLog;
  assert(receiptLog);
  await withCluster(async (cluster) => {
    const instance = await startNode(
      await cluster.leader(),
      genesis.relayers.slice(1),
      signer,
      {
        ...genesis,
        port: 0,
        dataDir: dir,
        op: {
          url: upstream,
          genesis: genesisHash,
          receiptLog,
          start: deployment.auditStartBlock,
        },
      },
    );
    try {
      for (let i = 0; i < 60 && !instance.leader(); i++) await sleep(100);
      assert(instance.leader());
      const url = `http://127.0.0.1:${instance.port}`;
      const hash = await checkRelay(dir, url, deployment, instance);
      const receipt = await intentRpc(url)<{ blockNumber: Hex; status: Hex }>(
        "ledgera_waitForFinality",
        hash,
        8000,
      );
      assert.equal(receipt.status, "0x1");
      const { input, gas } = await l2.getTransaction({ hash });
      const replay = (anchor: Hex) =>
        preflight(intentRpc(url), deployment, input, Number(gas), anchor);
      assert(deployment.bootstrapHash);
      assert.equal(await replay(deployment.bootstrapHash), "defer");
      assert.equal(
        await replay((await l2.getBlock({ blockTag: "finalized" })).hash),
        "INVALID_CHAIN_HASH",
      );
      const rpc = indexerRpc(url);
      const block = await rpc.block(BigInt(receipt.blockNumber));
      assert(block.transactions.some((t) => t.type === 126));
      assert(block.transactions.some((t) => t.hash === hash));
      const audit = auditSource(deployment, url);
      for (let i = 0; i < 24; i++) {
        const tip = await audit.tip();
        const commits = await rpc.headerCommitments(tip, 1);
        if (commits.length) {
          const blocks = await audit.blocks(
            BigInt(deployment.auditStartBlock),
            tip,
          );
          assert.equal(
            blocks.flatMap((b) => b.commitments)[0]?.headHash,
            instance.node.head(),
          );
          assert.deepEqual(
            blocks.flatMap((b) =>
              b.transactions.filter((t) => !t.protocol).map((t) => t.hash),
            ),
            [hash],
          );
          console.log(
            "Forked op-reth: bootstrap, relay, deposit, finalized receipt and audit passed",
          );
          return;
        }
        await sleep(500);
      }
      assert.fail("Missing finalized receipt commitment");
    } finally {
      instance.close();
      await instance.done;
    }
  });
} finally {
  if (container) docker("rm", "-f", container);
  await rm(base, { recursive: true, force: true });
}
