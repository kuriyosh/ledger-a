import { type Hex, zeroHash } from "viem";
import { expect, test, vi } from "vitest";
import type { Header } from "../src/rpc.ts";
import { indexerSync } from "../src/sync.ts";

function branch(digits: string) {
  const blocks = new Map<bigint, Header>();
  let parentHash: Hex = zeroHash;
  for (const [index, digit] of [...digits].entries()) {
    const number = BigInt(index);
    const hash = `0x${digit.repeat(64)}` as Hex;
    blocks.set(number, { number, hash, parentHash, timestamp: 100n + number });
    parentHash = hash;
  }
  return blocks;
}

function fixture(local: string, remote: string, start = 0n) {
  const indexed = branch(local);
  const chain = branch(remote);
  for (const height of indexed.keys())
    if (height < start) indexed.delete(height);
  const head = BigInt(remote.length - 1);
  const store: Parameters<typeof indexerSync>[0] = {
    tip: vi.fn(async () => Array.from(indexed.values()).at(-1)),
    append: vi.fn(async (_tip, block) => {
      indexed.set(block.number, block);
      return true;
    }),
  };
  function read(height: bigint) {
    const block = chain.get(height);
    if (!block) throw new Error("Missing block");
    return block;
  }
  const header = vi.fn(async (height: bigint) => read(height));
  const rpc: Parameters<typeof indexerSync>[1] = {
    latest: async () => head,
    header,
    block: async (height) => ({ ...read(height), transactions: [] }),
  };
  return {
    state: indexed,
    store,
    rpc,
    header,
    run: indexerSync(store, rpc, start, 1000).sync,
  };
}

test.each([
  ["abcdef", "abc"],
  ["abcde", "abcf0"],
  ["abc", "abdf"],
])(
  "does not rewrite finalized blocks when %s is served as %s",
  async (local, remote) => {
    const scenario = fixture(local, remote);
    await expect(scenario.run()).rejects.toThrow(
      "conflicts with finalized history",
    );
    expect(scenario.store.append).not.toHaveBeenCalled();
    expect(scenario.state).toEqual(branch(local));
  },
);

test("stops on a stale writer and retries from the stored position", async () => {
  const scenario = fixture("abc", "abcde");
  vi.mocked(scenario.store.append).mockResolvedValueOnce(false);
  await scenario.run();
  expect(scenario.store.append).toHaveBeenCalledTimes(1);
  await scenario.run();
  expect(scenario.state.size).toBe(5);
  expect(scenario.state.get(4n)).toMatchObject(branch("abcde").get(4n) ?? {});
});

test("verifies the parent of a partial scan and catches up in bounded batches", async () => {
  const remote = "123456789abcdef0".repeat(3);
  const scenario = fixture("", remote, 3n);
  await scenario.run();
  expect(scenario.header).toHaveBeenCalledWith(2n);
  expect(scenario.state.size).toBe(32);
  await scenario.run();
  expect(scenario.state.size).toBe(remote.length - 3);
});
