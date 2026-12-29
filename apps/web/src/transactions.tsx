"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { ApiError, api } from "./api";
import { copyText } from "./browser";
import { transactionOperation } from "./transaction-operation";
import { displayAmount, ErrorNotice, jsonPost, Status } from "./ui";

type Call = {
  contract: string;
  function: string;
  args?: Record<string, unknown>;
  signer?: string;
  inner?: Call[];
};
export type ChainTransaction = {
  hash: string;
  kind: string;
  blockNumber: string;
  txIndex: number;
  gasUsed: string;
  type: string;
  from: string;
  to: string | null;
  value: string;
  timestamp: string;
  safety: string;
  status: string;
  call: Call | null;
};
export type SequencerReceipt = { txHash: string; seq: string };

function calls(tx: ChainTransaction) {
  return tx.call?.inner ?? (tx.call ? [tx.call] : []);
}

export function transactionParticipants(tx: ChainTransaction) {
  const call = calls(tx).find((entry) =>
    ["transfer", "mint", "burn", "exchange", "exchangeTransfer"].includes(
      entry.function,
    ),
  );
  const order = call?.args?.order;
  if (
    order &&
    typeof order === "object" &&
    "recipient" in order &&
    typeof order.recipient === "string"
  )
    return { from: call?.signer ?? tx.from, to: order.recipient };
  const to = typeof call?.args?.to === "string" ? call.args.to : tx.to;
  return { from: call?.signer ?? tx.from, to };
}

export function transactionAmount(tx: ChainTransaction) {
  // An approval is a cap, not the amount paid at settlement.
  if (tx.kind === "SWAP" || calls(tx).some((c) => c.function === "setTerms"))
    return null;
  const token = calls(tx).find(
    (entry) =>
      ["JPYLA", "USDLA", "MockUSDC"].includes(entry.contract) &&
      ["transfer", "mint", "burn", "approve"].includes(entry.function),
  );
  const value =
    token?.args?.amount ?? token?.args?.value ?? token?.args?._value;
  return typeof value === "string" && /^\d+$/.test(value)
    ? `${displayAmount(value)} ${token?.contract}`
    : null;
}

export function explorerHref(query: string) {
  return `/explorer?q=${encodeURIComponent(query)}`;
}

type EventLog = {
  address: string;
  logIndex: number;
  name?: string;
  contract?: string;
  args?: Record<string, unknown>;
  topics: string[];
  data: string;
};

type Transaction = ChainTransaction & { events: EventLog[] };

export function TransactionDetail({
  hash,
  linkToExplorer = false,
}: {
  hash: string;
  linkToExplorer?: boolean;
}) {
  const [copyStatus, setCopyStatus] = useState("");
  const detail = useQuery({
    queryKey: ["indexer", "tx", hash],
    queryFn: ({ signal }) =>
      api<Transaction>("indexer", `/v1/txs/${hash}`, { signal }),
    refetchInterval: 5_000,
    retry: (count, error) =>
      count < 1 && !(error instanceof ApiError && error.status === 404),
  });
  const receipt = useQuery({
    queryKey: ["sequencer", "receipt", hash],
    queryFn: async ({ signal }) => {
      const response = await api<{ receipts: SequencerReceipt[] }>(
        "sequencer",
        "/v1/receipts/lookup",
        { ...jsonPost({ txHashes: [hash] }), signal },
      );
      return response.receipts[0] ?? null;
    },
    enabled: detail.isSuccess,
  });
  const transaction = detail.data;
  const operation = transaction && transactionOperation(transaction);
  const missing =
    detail.error instanceof ApiError && detail.error.status === 404;

  return (
    <div className="tx-detail">
      <div className="explorer-hash">
        <code>{hash}</code>
        <button
          type="button"
          className="secondary"
          onClick={async () =>
            setCopyStatus(
              (await copyText(hash))
                ? "コピーしました"
                : "ハッシュを選択してコピーしてください",
            )
          }
        >
          ハッシュをコピー
        </button>
      </div>
      {copyStatus && <p role="status">{copyStatus}</p>}
      {linkToExplorer && (
        <Link href={explorerHref(hash)}>ビューアーで開く</Link>
      )}
      {detail.isPending && <p role="status">取引を取得中…</p>}
      {missing ? (
        <p className="notice" role="status">
          取引が見つかりません。送信直後の取引は、チェーンへの取り込みと同期を待ってください。
        </p>
      ) : (
        <ErrorNotice error={detail.error} />
      )}
      {transaction && operation && (
        <>
          <h3>{operation.title}</h3>
          <p>{operation.description}</p>
          {transaction.status !== "success" && (
            <p className="error-notice">この操作は失敗しました。</p>
          )}
          <dl className="detail-pairs explorer-detail-pairs">
            {operation.fields.map((field) => (
              <div key={field.label}>
                <dt>{field.label}</dt>
                <dd>
                  {field.address ? (
                    <Link href={explorerHref(field.value)}>
                      <code>{field.value}</code>
                    </Link>
                  ) : (
                    field.value
                  )}
                </dd>
              </div>
            ))}
            <div>
              <dt>ブロック番号</dt>
              <dd>
                <Link href={explorerHref(transaction.blockNumber)}>
                  {transaction.blockNumber}
                </Link>
              </dd>
            </div>
            <div>
              <dt>L2 実行結果</dt>
              <dd className="tx-meta">
                <Status
                  value={transaction.status === "success" ? "成功" : "failed"}
                />
              </dd>
            </div>
            <div>
              <dt>OP Stack の確定段階</dt>
              <dd className="tx-meta">
                <Status value={transaction.safety} />
                <small>業務上の決済は L2 での実行成功時に確定します。</small>
              </dd>
            </div>
            <div>
              <dt>取引の送信元</dt>
              <dd>
                {operation.senderRole && (
                  <span>
                    {operation.senderRole}
                    <br />
                  </span>
                )}
                <Link href={explorerHref(transaction.from)}>
                  <code>{transaction.from}</code>
                </Link>
              </dd>
            </div>
            <div>
              <dt>呼び出し先</dt>
              <dd>
                {transaction.call && (
                  <span>
                    {transaction.call.contract}（スマートコントラクト）
                    <br />
                  </span>
                )}
                {transaction.to ? (
                  <Link href={explorerHref(transaction.to)}>
                    <code>{transaction.to}</code>
                  </Link>
                ) : (
                  "—"
                )}
              </dd>
            </div>
            <div>
              <dt>ガス使用量</dt>
              <dd>{transaction.gasUsed}</dd>
            </div>
            <div>
              <dt>ブロック内の位置</dt>
              <dd>{transaction.txIndex}</dd>
            </div>
          </dl>
          {transaction.call && (
            <details>
              <summary>呼び出し · {transaction.call.function}</summary>
              <pre>{JSON.stringify(transaction.call, null, 2)}</pre>
            </details>
          )}
          <h3>イベント ({transaction.events.length})</h3>
          {transaction.events.length > 0 && (
            <ul className="explorer-events">
              {transaction.events.map((event) => (
                <li key={event.logIndex}>
                  <details>
                    <summary>
                      {event.contract ? `${event.contract} · ` : ""}
                      {event.name ?? `ログ ${event.logIndex}`}
                    </summary>
                    <pre>{JSON.stringify(event, null, 2)}</pre>
                  </details>
                </li>
              ))}
            </ul>
          )}
          <ErrorNotice error={receipt.error} />
          {receipt.data && (
            <details>
              <summary>受付証 · 通番 {receipt.data.seq}</summary>
              <p>取引の受付順と受付時刻を示す署名付きのデータです。</p>
              <pre>{JSON.stringify(receipt.data, null, 2)}</pre>
            </details>
          )}
        </>
      )}
    </div>
  );
}
