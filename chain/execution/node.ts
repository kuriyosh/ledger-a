import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { type Address, getAddress, type Hex, type LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { OpUnavailable, RpcError } from "./op.ts";
import { rpcServer } from "./rpc.ts";
import { type Options, openSequencer } from "./sequencer.ts";

export async function startNode(
  databaseUrl: string,
  relayers: Address[],
  signer: LocalAccount,
  options: Options & { port: number; host?: string },
) {
  const node = await openSequencer(databaseUrl, relayers, signer, options);
  let running = true;
  let ready = false;
  const writable = () =>
    running && ready && !node.stopped() && !node.evidenceConflict();
  const server = rpcServer(node, writable);
  const close = () => {
    if (!running) return;
    running = false;
    server.close();
    server.closeAllConnections();
  };
  try {
    server.listen(options.port, options.host ?? "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    close();
    await node.close();
    throw error;
  }
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const run = async () => {
    while (running) {
      if (node.stopped()) throw new Error("Sequencer stopped");
      try {
        await node.pump();
        ready = true;
      } catch (error) {
        if (!(error instanceof OpUnavailable || error instanceof RpcError))
          throw error;
        ready = false;
        console.error("OP polling paused:", error.message);
      }
      await sleep(writable() ? 300 : 1000);
    }
  };
  const done = run().finally(async () => {
    close();
    await node.close();
  });
  return { node, writable, close, done, port: addr.port };
}

if (import.meta.main) {
  const env = process.env;
  assert(
    env.GENESIS_FILE &&
      env.OP_RPC_URL &&
      env.DATABASE_URL &&
      env.RECEIPT_KEY_FILE,
    "Missing node configuration",
  );
  const {
    chainId,
    gasLimit,
    relayers,
    registry,
    receiptSigner,
    relay,
    opGenesis,
    receiptLog,
  } = JSON.parse(await readFile(env.GENESIS_FILE, "utf8"));
  assert(
    Number.isSafeInteger(chainId) &&
      chainId > 0 &&
      Number.isSafeInteger(gasLimit) &&
      gasLimit >= 21000,
  );
  assert(Array.isArray(relayers) && relayers.length > 0);
  const signer = privateKeyToAccount(
    (await readFile(env.RECEIPT_KEY_FILE, "utf8")).trim() as Hex,
  );
  assert.equal(
    signer.address,
    getAddress(receiptSigner),
    "Wrong receipt signer",
  );
  assert.match(opGenesis, /^0x[0-9a-f]{64}$/i);
  const op = {
    url: env.OP_RPC_URL,
    genesis: opGenesis,
    receiptLog: getAddress(receiptLog),
    start: 1,
  };
  const instance = await startNode(
    env.DATABASE_URL,
    relayers.slice(1).map((a) => getAddress(a)),
    signer,
    {
      op,
      chainId,
      gasLimit,
      relay,
      registry: getAddress(registry),
      host: env.HOST,
      port: Number(env.PORT ?? 8545),
    },
  );
  process.once("SIGTERM", instance.close);
  process.once("SIGINT", instance.close);
  await instance.done;
}
