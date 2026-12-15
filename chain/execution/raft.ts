import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

async function reserve() {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const addr = listener.address();
  assert(addr && typeof addr === "object");
  return { url: `http://127.0.0.1:${addr.port}`, listener };
}

async function rpc(url: string, path: string, body: object, timeout = 3000) {
  // A leader election can interrupt linearizable reads. Never retry an ambiguous log append.
  const deadline = performance.now() + 6000;
  for (;;) {
    try {
      const response = await fetch(`${url}/v3/${path}`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(timeout),
      });
      if (!response.ok)
        throw new Error(`etcd ${path}: ${await response.text()}`);
      return await response.json();
    } catch (error) {
      if (path !== "kv/range" || performance.now() >= deadline) throw error;
      await sleep(100);
    }
  }
}

const encode = (text: string) => Buffer.from(text).toString("base64");
const key = (index: number) =>
  encode(`/log/${String(index).padStart(12, "0")}`);

export class Journal<T> {
  private url: string;
  private next = 1;
  private writer?: string;

  constructor(url: string, writer?: string) {
    this.url = url;
    this.writer = writer;
  }

  async elect() {
    assert(this.writer);
    const key = encode("/writer");
    const value = encode(this.writer);
    // A stale owner can only delay election: the transaction below rechecks ownership.
    const current = await rpc(this.url, "kv/range", {
      key,
      serializable: true,
    });
    const owner = current.kvs?.[0]?.value;
    if (owner && owner !== value) return false;
    const { ID } = await rpc(this.url, "lease/grant", { TTL: "4" });
    assert(ID && ID !== "0");
    const result = await rpc(this.url, "kv/txn", {
      compare: [
        owner
          ? { key, target: "VALUE", result: "EQUAL", value }
          : { key, target: "VERSION", result: "EQUAL", version: "0" },
      ],
      success: [{ request_put: { key, value, lease: ID } }],
    });
    return result.succeeded === true;
  }

  async bind(identity: string) {
    const key = encode("/genesis");
    const value = encode(identity);
    const response = await rpc(this.url, "kv/txn", {
      compare: [{ key, target: "VERSION", result: "EQUAL", version: "0" }],
      success: [{ request_put: { key, value } }],
      failure: [{ request_range: { key } }],
    });
    if (!response.succeeded)
      assert.equal(
        response.responses[0].response_range.kvs[0].value,
        value,
        "Cluster genesis mismatch",
      );
  }

  async append(record: T) {
    const slot = key(this.next);
    const value = encode(JSON.stringify(record));
    // An ambiguous timeout or a concurrent writer requires replay, never an overwrite.
    const result = await rpc(this.url, "kv/txn", {
      compare: [
        { key: slot, target: "VERSION", result: "EQUAL", version: "0" },
        ...(this.writer
          ? [
              {
                key: encode("/writer"),
                target: "VALUE",
                result: "EQUAL",
                value: encode(this.writer),
              },
            ]
          : []),
      ],
      success: [{ request_put: { key: slot, value } }],
    });
    assert.equal(result.succeeded, true, "Journal conflict: replay required");
    this.next++;
  }

  async *replay(serializable = false): AsyncGenerator<T> {
    for (;;) {
      const page = await rpc(this.url, "kv/range", {
        key: key(this.next),
        range_end: encode("/log0"),
        serializable,
        limit: "32",
      });
      for (const entry of page.kvs ?? []) {
        assert.equal(entry.key, key(this.next), "Non-contiguous log");
        this.next++;
        yield JSON.parse(Buffer.from(entry.value, "base64").toString());
      }
      if (!page.more) return;
    }
  }
}

async function stop(process: ChildProcess) {
  if (process.exitCode !== null || process.signalCode !== null || !process.pid)
    return;
  const closed = once(process, "close");
  process.kill("SIGKILL");
  await closed;
}

export async function withCluster(
  run: (cluster: {
    members: () => string[];
    leader: () => Promise<string>;
    stop: (url: string) => Promise<void>;
    follower: (leader: string) => string;
  }) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "ledgera-raft-"));
  const nodes = new Map<string, ChildProcess>();
  const ports = await Promise.all(Array.from({ length: 6 }, reserve));
  try {
    const peers = ports
      .slice(3)
      .map(({ url }, i) => `n${i}=${url}`)
      .join(",");
    for (const { listener } of ports) listener.close();
    for (let i = 0; i < 3; i++) {
      const client = ports[i].url;
      const peer = ports[i + 3].url;
      const child = spawn(
        "etcd",
        [
          "--name",
          `n${i}`,
          "--data-dir",
          join(dir, `n${i}`),
          "--initial-cluster",
          peers,
          "--listen-client-urls",
          client,
          "--advertise-client-urls",
          client,
          "--listen-peer-urls",
          peer,
          "--initial-advertise-peer-urls",
          peer,
          "--log-level",
          "error",
        ],
        { stdio: ["ignore", "ignore", "inherit"], timeout: 180_000 },
      );
      await once(child, "spawn");
      nodes.set(client, child);
    }
    await run({
      members: () => Array.from(nodes.keys()),
      async leader() {
        for (let attempt = 0; attempt < 80; attempt++) {
          const status = await Promise.all(
            Array.from(nodes.keys(), async (url) => {
              const result = await rpc(
                url,
                "maintenance/status",
                {},
                500,
              ).catch(() => undefined);
              return {
                url,
                id: result?.header.member_id,
                leader: result?.leader,
              };
            }),
          );
          const leader = status.find(
            (node) => node.id && node.id === node.leader,
          );
          if (leader && status.every((node) => node.leader === leader.id))
            return leader.url;
          await sleep(100);
        }
        throw new Error("etcd leader election timed out");
      },
      async stop(url) {
        const child = nodes.get(url);
        assert(child);
        await stop(child);
        nodes.delete(url);
      },
      follower(leader) {
        const url = Array.from(nodes.keys()).find((node) => node !== leader);
        assert(url);
        return url;
      },
    });
  } finally {
    await Promise.all(Array.from(nodes.values(), stop));
    await rm(dir, { recursive: true, force: true });
  }
}
