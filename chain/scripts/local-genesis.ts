import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { gunzipSync } from "node:zlib";
import { parse, stringify } from "smol-toml";
import { parseEther, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { chainIntent } from "./op-intent.ts";

const dir = "chain/runtime/local";
const l1 = 3151908;
const l2 = 901;
const slot = 4;

function account() {
  const key = generatePrivateKey();
  return { key, address: privateKeyToAccount(key).address };
}

export function executionGenesis(
  alloc: Record<string, unknown>,
  timestamp: string,
  batcher: string,
) {
  assert(!Object.hasOwn(alloc, batcher.toLowerCase()));
  return {
    config: {
      chainId: l1,
      homesteadBlock: 0,
      eip150Block: 0,
      eip155Block: 0,
      eip158Block: 0,
      byzantiumBlock: 0,
      constantinopleBlock: 0,
      petersburgBlock: 0,
      istanbulBlock: 0,
      berlinBlock: 0,
      londonBlock: 0,
      terminalTotalDifficulty: 0,
      shanghaiTime: 0,
      cancunTime: 0,
      pragueTime: 0,
      blobSchedule: {
        cancun: { target: 3, max: 6, baseFeeUpdateFraction: 3338477 },
        prague: { target: 6, max: 9, baseFeeUpdateFraction: 5007716 },
      },
    },
    difficulty: "0x0",
    gasLimit: toHex(60000000),
    timestamp,
    alloc: {
      ...alloc,
      [batcher.toLowerCase()]: { balance: toHex(parseEther("10000")) },
    },
  };
}

function prepare(deployer: string) {
  if (existsSync(dir)) return;
  const work = mkdtempSync(`${dir}.`);
  try {
    const admin = account(),
      batcher = account(),
      challenger = account();
    const run = (...args: string[]) =>
      execFileSync(
        deployer,
        ["--log.level", "error", ...args, "--workdir", work],
        {
          env: { HOME: process.env.HOME, PATH: process.env.PATH },
          stdio: "inherit",
        },
      );
    run(
      "init",
      "--intent-type",
      "custom",
      "--l1-chain-id",
      String(l1),
      "--l2-chain-ids",
      String(l2),
    );
    const intentFile = `${work}/intent.toml`;
    const intent = parse(readFileSync(intentFile, "utf8"));
    const expected = chainIntent(admin.address, {
      unsafeBlockSigner: account().address,
      batcher: batcher.address,
      proposer: account().address,
      challenger: challenger.address,
    });
    assert(Array.isArray(intent.chains) && intent.chains.length === 1);
    Object.assign(intent.chains[0], expected, {
      eip1559DenominatorCanyon: 250,
      eip1559Denominator: 50,
      eip1559Elasticity: 6,
      deployOverrides: { ...expected.deployOverrides, l1BlockTime: slot },
    });
    intent.fundDevAccounts = true;
    intent.superchainRoles = {
      SuperchainProxyAdminOwner: admin.address,
      SuperchainGuardian: admin.address,
      Challenger: challenger.address,
    };
    writeFileSync(intentFile, stringify(intent));
    run("apply", "--deployment-target", "genesis", "--no-verify");
    const state = JSON.parse(readFileSync(`${work}/state.json`, "utf8"));
    const alloc = JSON.parse(
      gunzipSync(Buffer.from(state.l1StateDump, "base64")).toString(),
    );
    const timestamp = state.opChainDeployments[0].startBlock.timestamp;
    const genesis = executionGenesis(alloc, timestamp, batcher.address);
    writeFileSync(`${work}/l1.json`, JSON.stringify(genesis));
    writeFileSync(
      `${work}/beacon.json`,
      JSON.stringify({
        ALTAIR_FORK_EPOCH: "0",
        BELLATRIX_FORK_EPOCH: "0",
        CAPELLA_FORK_EPOCH: "0",
        DENEB_FORK_EPOCH: "0",
        ELECTRA_FORK_EPOCH: "0",
        SECONDS_PER_SLOT: String(slot),
        SLOT_DURATION_MS: String(slot * 1000),
        DEPOSIT_CHAIN_ID: String(l1),
        DEPOSIT_NETWORK_ID: String(l1),
        TERMINAL_TOTAL_DIFFICULTY: "0",
      }),
    );
    for (const name of ["jwt", "l1-jwt"])
      writeFileSync(`${work}/${name}.txt`, randomBytes(32).toString("hex"));
    writeFileSync(
      `${work}/keys.env`,
      `ADMIN_PRIVATE_KEY=${admin.key}\nBATCHER_PRIVATE_KEY=${batcher.key}\nL2_CHAIN_ID=${l2}\nLOCAL_GENESIS_TIME=${Number(timestamp)}\n`,
      { mode: 0o600 },
    );
    renameSync(work, dir);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function anchor(deployer: string, hash: string) {
  assert.match(hash, /^0x[0-9a-f]{64}$/);
  const file = `${dir}/rollup.json`;
  if (existsSync(file)) {
    assert.equal(
      JSON.parse(readFileSync(file, "utf8")).genesis.l1.hash,
      hash,
      "Local L1 volume does not match the rollup",
    );
    return;
  }
  const inspect = (kind: string) =>
    JSON.parse(
      execFileSync(deployer, ["inspect", kind, "--workdir", dir, String(l2)], {
        encoding: "utf8",
        maxBuffer: 32 << 20,
      }),
    );
  const genesis = inspect("genesis"),
    rollup = inspect("rollup");
  assert.equal(genesis.config.chainId, l2);
  assert.equal(rollup.l1_chain_id, l1);
  assert.equal(rollup.l2_chain_id, l2);
  assert.equal(rollup.block_time, 2);
  assert.equal(rollup.genesis.l1.number, 0);
  // Funding the batcher changes the state root of op-deployer's provisional L1 genesis.
  rollup.genesis.l1.hash = hash;
  for (const [name, data] of [
    ["genesis", genesis],
    ["rollup", rollup],
  ]) {
    writeFileSync(`${dir}/${name}.tmp`, JSON.stringify(data));
    renameSync(`${dir}/${name}.tmp`, `${dir}/${name}.json`);
  }
}

if (import.meta.main) {
  const [, , deployer, hash] = process.argv;
  assert(deployer);
  if (hash) anchor(deployer, hash);
  else prepare(deployer);
}
