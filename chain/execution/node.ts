import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { type Address, getAddress, type Hex, type LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { OpUnavailable, RpcError } from "./op.ts";
import { rpcServer } from "./rpc.ts";
import { type Options, openSequencer } from "./sequencer.ts";

export async function startNode(
  endpoint: string,
  relayers: Address[],
  signer: LocalAccount,
  options: Options & { port: number; host?: string },
) {
  const node = await openSequencer(endpoint, relayers, signer, {
    ...options,
    writer: randomUUID(),
  });
  let deadline = 0;
  let running = true;
  let ready = false;
  const electedHere = () =>
    running && !node.stopped() && performance.now() < deadline;
  const leader = () => ready && electedHere();
  const server = rpcServer(node, leader);
  const close = () => {
    running = false;
    server.close();
    server.closeAllConnections();
    node.close();
  };
  try {
    server.listen(options.port, options.host ?? "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    close();
    throw error;
  }
  const addr = server.address();
  assert(addr && typeof addr === "object");
  let poll = 0;
  const run = async () => {
    let renew = 0;
    while (running) {
      if (node.stopped()) throw new Error("Sequencer stopped");
      if (performance.now() >= renew) {
        const start = performance.now();
        const elected = await node.elect();
        if (elected && !electedHere()) {
          ready = false;
          await node.sync();
        }
        deadline = elected ? start + 3000 : 0;
        renew = start + 1000;
      }
      if (electedHere()) {
        if (performance.now() >= poll) {
          try {
            await node.pump();
            ready = true;
          } catch (error) {
            if (!(error instanceof OpUnavailable || error instanceof RpcError))
              throw error;
            ready = false;
            console.error("OP polling paused:", error.message);
          }
          poll = performance.now() + (ready ? 300 : 1000);
        }
      } else await node.sync(true);
      await sleep(50);
    }
  };
  const done = run()
    .catch((error) => {
      if (running) throw error;
    })
    .finally(close);
  return { node, leader, close, done, port: addr.port };
}

if (import.meta.main) {
  const env = process.env;
  assert(
    env.GENESIS_FILE && env.OP_RPC_URL && env.ETCD_URL && env.RECEIPT_KEY_FILE,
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
    env.ETCD_URL,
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
