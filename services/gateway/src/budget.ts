import type { openDatabase } from "@ledgera/shared/db";
import type { RelayBody } from "@ledgera/shared/intent";
import { sql } from "drizzle-orm";
import type { Address } from "viem";

export async function reserve(
  db: Awaited<ReturnType<typeof openDatabase>>["db"],
  env: { DAILY_COUNT: number; DAILY_WEI: bigint },
  payer: Address,
  body: Pick<RelayBody, "intentHash"> & {
    intent: Pick<RelayBody["intent"], "vaspId" | "requestId">;
  },
  amount: bigint,
) {
  const { intentHash, intent } = body;
  const { vaspId, requestId } = intent;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${vaspId})`);
    const result = await tx.execute(sql`
      insert into relays(hash,vasp_id,request_id,payer,reserved)
      select ${intentHash},${vaspId},${requestId},${payer},${amount}
      from relays where vasp_id=${vaspId} and hash<>${intentHash}
        and (cost is null or created_at>=date_trunc('day',now()))
      having count(*)<${env.DAILY_COUNT}
        and coalesce(sum(coalesce(cost,reserved)),0)+${amount}<=${String(env.DAILY_WEI)}
      on conflict(hash) do update set reserved=excluded.reserved
        where relays.submission is null and relays.receipt is null and relays.cost is null
      returning hash`);
    return result.rowCount === 1;
  });
}
