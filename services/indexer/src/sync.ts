import { setTimeout } from "node:timers/promises";
import { logService } from "@ledgera/shared/server";
import type { IndexerStore } from "./db/store.ts";
import type { indexerRpc } from "./rpc.ts";

type Chain = Pick<ReturnType<typeof indexerRpc>, "latest" | "header" | "block">;
type Store = Pick<IndexerStore, "tip" | "append"> &
  Partial<Pick<IndexerStore, "backfill">>;

export function indexerSync(
  store: Store,
  rpc: Chain,
  start: bigint,
  interval: number,
) {
  async function sync(signal?: AbortSignal) {
    const latest = await rpc.latest();
    const anchor = await rpc.header(latest);
    let indexed = await store.tip();
    if (indexed) {
      const prior = indexed;
      const sameTip =
        prior.number <= latest &&
        (prior.number === latest
          ? anchor.hash
          : (await rpc.header(prior.number)).hash) === prior.hash;
      if (!sameTip)
        throw new Error("Sequencer tip conflicts with finalized history");
    }

    if (store.backfill && !(await store.backfill())) return;

    const first = (indexed?.number ?? start - 1n) + 1n;
    const end = latest < first + 31n ? latest : first + 31n;
    let parent = indexed?.hash;
    if (parent === undefined && first > 0n && first <= end)
      parent = (await rpc.header(first - 1n)).hash;
    for (let height = first; height <= end; ++height) {
      signal?.throwIfAborted();
      const block = await rpc.block(height);
      const canonical = height === latest ? anchor : await rpc.header(height);
      if (
        canonical.hash !== block.hash ||
        (parent && block.parentHash !== parent)
      )
        throw new Error("Block does not match the current L2 branch");
      if (!(await store.append(indexed, block))) return;
      indexed = { number: block.number, hash: block.hash };
      parent = block.hash;
    }
  }

  return {
    sync,
    async run(signal: AbortSignal) {
      while (!signal.aborted) {
        try {
          await sync(signal);
        } catch (error) {
          if (!signal.aborted)
            logService("indexer", "error", "L2 scan did not advance", null, {
              reason: error instanceof Error ? error.message : "Unknown error",
            });
        }
        await setTimeout(interval, undefined, { signal }).catch(() => {});
      }
    },
  };
}
