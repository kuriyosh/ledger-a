import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { SLOTS_PER_EPOCH } from "@lodestar/params";
import { ssz } from "@lodestar/types";

const path = "/data/head.ssz";
const mode = process.argv[2];
assert(["save", "verify", "boundary"].includes(mode));
const save = mode === "save";
const beacon = "http://127.0.0.1:9596";

// Lodestar restores the head and its parent, but not every earlier block in the epoch.
// The checkpoint root needed by the next justification must be one of those two blocks.
if (mode === "boundary") {
  const signal = AbortSignal.timeout(90000);
  while (true) {
    const response = await fetch(`${beacon}/eth/v1/beacon/headers/head`, {
      signal,
    });
    assert(response.ok, `Cannot read beacon head: ${response.status}`);
    const { data, execution_optimistic } = await response.json();
    const slot = Number(data.header.message.slot);
    if (!execution_optimistic && slot % SLOTS_PER_EPOCH === 0) break;
    await sleep(500, undefined, { signal });
  }
  process.exit(0);
}
const signal = AbortSignal.timeout(10000);
const reply = await fetch("http://l1-geth:8545", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "eth_getBlockByNumber",
    params: ["latest", false],
  }),
  signal,
});
assert(reply.ok, "Cannot read local Geth head");
const { result: head } = await reply.json();
assert(head?.hash, "Missing local Geth head");

// A forced checkpoint has no peer to correct it if Docker stopped without saving the latest head.
if (!save && !existsSync(path)) {
  assert.equal(
    head.number,
    "0x0",
    "Missing local beacon checkpoint for an existing Geth chain",
  );
} else {
  let bytes;
  if (save) {
    const response = await fetch(`${beacon}/eth/v2/debug/beacon/states/head`, {
      headers: { accept: "application/octet-stream" },
      signal,
    });
    assert(response.ok, `Cannot save beacon head: ${response.status}`);
    bytes = new Uint8Array(await response.arrayBuffer());
  } else {
    bytes = readFileSync(path);
  }
  const state = ssz.fulu.BeaconState.deserialize(bytes);
  const hash = `0x${Buffer.from(state.latestExecutionPayloadHeader.blockHash).toString("hex")}`;
  assert.equal(
    hash,
    head.hash,
    "Local beacon checkpoint does not match Geth head",
  );
  assert.equal(
    state.genesisTime,
    Number(process.env.LOCAL_GENESIS_TIME),
    "Wrong beacon genesis time",
  );
  if (save) {
    assert(
      state.slot % SLOTS_PER_EPOCH <= 1,
      "Missed beacon checkpoint boundary; retry local-down",
    );
    writeFileSync(`${path}.tmp`, bytes, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
}
