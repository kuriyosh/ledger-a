import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import {
  calldata,
  type ForwardPayload,
  requestId,
} from "@ledgera/shared/intent";
import { sql } from "drizzle-orm";
import { bytesToHex, type Hex } from "viem";
import { claim, type IntentStore } from "../intents.ts";
import type { Transfer } from "./transfers.ts";

type Database = Awaited<ReturnType<typeof openDatabase>>["db"];
type Tx = Pick<Database, "execute">;

// Each VASP has its own schema. Lock the head before any wallet lock when assigning a predecessor.
export const orderLock = sql`select singleton from vasp_chain for update`;

export const pendingSuspensions = sql`select id,resource from requests where kind='suspend' and outcome is null`;

export async function canSign(
  tx: Tx,
  operation: "transfer" | "suspend" | "exclusive" = "exclusive",
) {
  const { rows } = await tx.execute(sql`
    select 1 from vasp_chain where exclusive_request is not null
    union all select 1 from registry_requests
    union all select 1 from (${pendingSuspensions}) s where ${operation !== "suspend"}
    union all select 1 from swaps where status='submitted' and forward_requests is not null
    union all select 1 from pending_transactions p join transfers t on t.id=p.transfer_id
    where ${operation !== "transfer"} or t.status <> 'submitted' limit 1`);
  return !rows.length;
}

export async function exclusiveOrder(
  db: Database,
  intents: Pick<IntentStore, "load" | "prepare" | "settleExclusive">,
  id: string,
  owner: "demo" | "inventory",
  kind: "treasury:register" | "treasury:deposit" | "terms",
  input: unknown,
  build: () => Promise<ForwardPayload | ForwardPayload[]>,
) {
  const body = await db.transaction(async (tx) => {
    await tx.execute(orderLock);
    await claim(tx, id, owner, kind, id, input);
    const previous = await intents.load(id, tx);
    if (previous) return previous;
    if (!(await canSign(tx)))
      throw new ServiceError(
        "OPERATION_IN_PROGRESS",
        "VASP transaction pending",
        409,
      );
    const signed = await intents.prepare(tx, id, await build());
    // The HTTP handler may disappear before the Gateway's response reaches us.
    await tx.execute(sql`update vasp_chain set exclusive_request=${id}`);
    return signed;
  });
  return intents.settleExclusive(body, 8000);
}

export const walletLock = (customerId: string) =>
  sql`select pg_advisory_xact_lock(hashtext(current_schema() || ':wallet:' || ${customerId}))`;

type Signed = { request: ForwardPayload; chainHash: Hex; firstBlock: bigint };
type Cancellation = { id: string; request: ForwardPayload; chainHash: Hex };

export async function audit(tx: Tx, id: string, stage: string, data: object) {
  const evidence = JSON.stringify(data, (_, value) =>
    typeof value === "bigint" ? String(value) : value,
  );
  await tx.execute(
    sql`insert into transfer_audit(request_id,stage,evidence) values (${id},${stage},${evidence})`,
  );
}

export async function ensureAvailable(tx: Tx, customerId: string) {
  const { rows } = await tx.execute(
    sql`select 1 from (${pendingSuspensions}) s where resource=${customerId}
        union all select 1 from wallets where customer_id=${customerId} and suspended`,
  );
  if (rows.length)
    throw new ServiceError(
      "ACCOUNT_SUSPENDED",
      "Account suspended or suspension pending",
      409,
    );
  const failures = await tx.execute(
    sql`select 1 from pending_transactions p join transfers t on t.id=p.transfer_id where t.status='failed' limit 1`,
  );
  if (failures.rows.length)
    throw new ServiceError(
      "OPERATION_IN_PROGRESS",
      "Waiting for signed cancellation",
      409,
    );
}

export async function reservation(tx: Tx, row: Transfer, confirmed: Hex) {
  const id = row.customerId;
  const [state] = (
    await tx.execute<{ confirmed_hash: Hex; anticipated_hash: Hex }>(sql`
    select h.confirmed_hash,h.anticipated_hash from vasp_chain h
    where exists(select 1 from pending_transactions)
  `)
  ).rows;
  // A finalized debit already counted in the balance must be reconciled before subtracting reservations.
  if (state && state.confirmed_hash !== confirmed) return;
  const [reserved] = (
    await tx.execute<{ amount: string }>(
      sql`select amount from reserved_balances where customer_id=${id} and token=${row.token}`,
    )
  ).rows;
  return {
    prevChainHash: state?.anticipated_hash ?? confirmed,
    reserved: BigInt(reserved?.amount ?? 0),
  };
}

export async function reserve(
  tx: Tx,
  row: Transfer,
  confirmed: Hex,
  signed: Signed,
  balances: { balance: bigint; frozen: bigint; reserved: bigint },
) {
  const { request, chainHash } = signed;
  await tx.execute(
    sql`update vasp_chain set confirmed_hash=${confirmed},anticipated_hash=${chainHash}`,
  );
  await tx.execute(sql`insert into pending_transactions(transfer_id,customer_id,prev_hash,next_hash)
    values(${row.id},${row.customerId},${request.prevChainHash},${chainHash})`);
  await audit(tx, row.id.slice(3), "SIGNED", {
    ...balances,
    ...signed,
    input: calldata(request),
  });
}

export type ExecutionEvidence = {
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  transactionIndex: number;
  status: "success" | "reverted";
};

export async function settle(
  tx: Tx,
  row: Transfer,
  execution?: ExecutionEvidence,
) {
  const [pending] = (
    await tx.execute<{
      prev_hash: Hex;
      next_hash: Hex;
      confirmed_hash: Hex;
    }>(sql`
    select p.prev_hash,p.next_hash,h.confirmed_hash from pending_transactions p cross join vasp_chain h
    where transfer_id=${row.id}
  `)
  ).rows;
  if (!pending) return;
  if (row.status === "confirmed") {
    if (pending.confirmed_hash !== pending.prev_hash)
      throw new Error("Predecessor receipt has not been reconciled");
    await tx.execute(
      sql`update vasp_chain set confirmed_hash=${pending.next_hash}`,
    );
    await tx.execute(
      sql`delete from pending_transactions where transfer_id=${row.id}`,
    );
  }
  await audit(
    tx,
    row.id.slice(3),
    row.status === "submitted" ? "ACCEPTED" : row.status.toUpperCase(),
    {
      txHash: row.txHash && bytesToHex(row.txHash),
      seq: row.receiptSeq,
      blockNumber: row.blockNumber,
      blockHash: row.blockHash && bytesToHex(row.blockHash),
      logIndex: row.logIndex,
      execution,
      error: row.errorCode,
    },
  );
}

const failedHeads = sql`select p.customer_id,h.confirmed_hash,h.cancellation from vasp_chain h
  join pending_transactions p on p.prev_hash=h.confirmed_hash
  where not exists(select 1 from pending_transactions q join transfers t on t.id=q.transfer_id
    where t.status<>'failed')`;

export async function recoveries(db: Database) {
  return (await db.execute<{ customer_id: string }>(failedHeads)).rows.map(
    (row) => row.customer_id,
  );
}

export async function cancellation(
  db: Database,
  customerId: string,
  sign: (id: string, expected: Hex) => Promise<Signed | undefined>,
) {
  return db.transaction(async (tx) => {
    await tx.execute(orderLock);
    await tx.execute(walletLock(customerId));
    const [head] = (
      await tx.execute<{
        confirmed_hash: Hex;
        cancellation: Cancellation | null;
      }>(sql`${failedHeads} and p.customer_id=${customerId}`)
    ).rows;
    if (!head) return;
    if (head.cancellation) return head.cancellation;
    const id = requestId();
    const signed = await sign(id, head.confirmed_hash);
    if (!signed || signed.request.prevChainHash !== head.confirmed_hash) return;
    const value = { id, request: signed.request, chainHash: signed.chainHash };
    await claim(tx, id, customerId, "cancel", id, head.confirmed_hash);
    await tx.execute(
      sql`update vasp_chain set cancellation=${JSON.stringify(value)}`,
    );
    await audit(tx, id, "SIGNED", {
      ...signed,
      input: calldata(signed.request),
    });
    return value;
  });
}

export async function finishCancellation(
  db: Database,
  customerId: string,
  cancel: Cancellation,
  proof?: { txHash: Hex; blockHash: Hex },
) {
  await db.transaction(async (tx) => {
    await tx.execute(orderLock);
    await tx.execute(walletLock(customerId));
    const changed =
      await tx.execute(sql`update vasp_chain set cancellation=null,
      confirmed_hash=coalesce(${proof ? cancel.chainHash : null},confirmed_hash),
      anticipated_hash=coalesce(${proof ? cancel.chainHash : null},anticipated_hash)
      where exists (select 1 from pending_transactions p where p.customer_id=${customerId} and p.prev_hash=vasp_chain.confirmed_hash)
      and cancellation->>'id'=${cancel.id}`);
    if (!changed.rowCount) return;
    await audit(tx, cancel.id, proof ? "CONFIRMED" : "FAILED", proof ?? {});
    if (!proof) return;
    const removed = await tx.execute<{ transfer_id: string }>(
      sql`delete from pending_transactions returning transfer_id`,
    );
    for (const row of removed.rows)
      await audit(tx, row.transfer_id.slice(3), "CANCELLED", {
        ...proof,
        cancellation: cancel.id,
      });
  });
}
