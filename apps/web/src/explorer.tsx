"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api } from "./api";
import { transactionOperation } from "./transaction-operation";
import {
  type ChainTransaction,
  explorerHref,
  TransactionDetail,
  transactionAmount,
  transactionParticipants,
} from "./transactions";
import { ErrorNotice, formData, Status, shortAddress } from "./ui";

type ListFilter = { kind: "address" | "block"; value: string };

function parseSearch(
  value: string,
): ListFilter | { kind: "hash"; value: string } | null | undefined {
  if (value === "") return undefined;
  if (/^0x[0-9a-f]{64}$/i.test(value))
    return { kind: "hash", value: value.toLowerCase() };
  if (/^0x[0-9a-f]{40}$/i.test(value))
    return { kind: "address", value: value.toLowerCase() };
  if (/^(?:\d{1,19}|0x[0-9a-f]{1,16})$/i.test(value)) {
    const block = BigInt(value);
    if (block <= 0x7fff_ffff_ffff_ffffn)
      return { kind: "block", value: block.toString() };
  }
  return null;
}

const time = new Intl.DateTimeFormat("ja-JP", {
  dateStyle: "short",
  timeStyle: "medium",
});

function TransactionList({ filter }: { filter?: ListFilter }) {
  const [includeL1Attributes, setIncludeL1Attributes] = useState(false);
  const [pages, setPages] = useState<(string | null)[]>([null]);
  const before = pages[pages.length - 1];
  const list = useQuery({
    queryKey: ["indexer", "explorer", filter, includeL1Attributes, before],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        limit: "25",
        includeL1Attributes: String(includeL1Attributes),
      });
      if (filter) params.set(filter.kind, filter.value);
      if (before) params.set("before", before);
      return api<{
        transactions: ChainTransaction[];
        nextBefore: string | null;
        blockNumber: string | null;
      }>("indexer", `/v1/txs?${params}`, { signal });
    },
    refetchInterval: before ? false : 5_000,
  });
  const next = list.data?.nextBefore;

  return (
    <section className="explorer-card" aria-labelledby="explorer-results">
      <div className="explorer-card-header">
        <div>
          <h2 id="explorer-results">
            {filter?.kind === "block"
              ? `ブロック ${filter.value} の取引`
              : filter
                ? "アドレスの取引"
                : "最近の取引"}
          </h2>
          {list.data?.blockNumber && (
            <p className="small-note">
              取り込み済み L2 ブロック {list.data.blockNumber}
            </p>
          )}
        </div>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={includeL1Attributes}
            onChange={(event) => {
              setIncludeL1Attributes(event.currentTarget.checked);
              setPages([null]);
            }}
          />
          L1 属性取引を含める
        </label>
      </div>
      {list.isPending && (
        <p className="notice" role="status">
          取引を取得中…
        </p>
      )}
      <ErrorNotice error={list.error} />
      {list.data &&
        (list.data.transactions.length === 0 ? (
          <p className="notice" role="status">
            該当する取引がありません。
          </p>
        ) : (
          <div className="explorer-table-wrap">
            <table className="explorer-table">
              <thead>
                <tr>
                  <th scope="col">取引ハッシュ</th>
                  <th scope="col">ブロック / 時刻</th>
                  <th scope="col">操作</th>
                  <th scope="col">送信元 → 宛先</th>
                  <th scope="col">結果 / OP Stack の確定段階</th>
                </tr>
              </thead>
              <tbody>
                {list.data.transactions.map((tx) => {
                  const { from, to } =
                    tx.status === "success" ? transactionParticipants(tx) : tx;
                  const amount = transactionAmount(tx);
                  const operation = transactionOperation(tx);
                  return (
                    <tr key={tx.hash}>
                      <td>
                        <Link href={explorerHref(tx.hash)} title={tx.hash}>
                          <code>{shortAddress(tx.hash)}</code>
                        </Link>
                      </td>
                      <td>
                        <Link href={explorerHref(tx.blockNumber)}>
                          {tx.blockNumber}
                        </Link>
                        <time dateTime={tx.timestamp}>
                          {time.format(new Date(tx.timestamp))}
                        </time>
                      </td>
                      <td>
                        {operation.title}
                        {operation.fields.map((field) => (
                          <small key={field.label}>
                            {field.label}:{" "}
                            {field.address ? (
                              <Link
                                href={explorerHref(field.value)}
                                title={field.value}
                              >
                                <code>{shortAddress(field.value)}</code>
                              </Link>
                            ) : (
                              field.value
                            )}
                          </small>
                        ))}
                        {amount && <small>{amount}</small>}
                      </td>
                      <td className="explorer-addresses">
                        <Link href={explorerHref(from)} title={from}>
                          <code>{shortAddress(from)}</code>
                        </Link>
                        {to && (
                          <>
                            {" "}
                            →{" "}
                            <Link href={explorerHref(to)} title={to}>
                              <code>{shortAddress(to)}</code>
                            </Link>
                          </>
                        )}
                      </td>
                      <td>
                        <div className="tx-meta">
                          <Status
                            value={tx.status === "success" ? "成功" : "failed"}
                          />
                          <Status value={tx.safety} />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}
      {(pages.length > 1 || next) && (
        <div className="explorer-pagination">
          <button
            type="button"
            className="secondary"
            disabled={pages.length === 1}
            onClick={() => setPages((current) => current.slice(0, -1))}
          >
            前へ
          </button>
          <span>ページ {pages.length}</span>
          <button
            type="button"
            className="secondary"
            disabled={!next}
            onClick={() => {
              if (next) setPages((current) => [...current, next]);
            }}
          >
            次へ
          </button>
        </div>
      )}
    </section>
  );
}

export function TransactionExplorer({ search }: { search: string }) {
  const router = useRouter();
  const current = parseSearch(search);
  const [invalid, setInvalid] = useState(current === null);

  return (
    <div className="explorer">
      <header className="explorer-card explorer-search">
        <h1>取引ビューアー</h1>
        <form
          className="form-grid"
          onSubmit={(event) => {
            const input = String(formData(event).get("search") ?? "").trim();
            const value = parseSearch(input);
            setInvalid(value === null);
            if (value !== null)
              router.push(value ? explorerHref(value.value) : "/explorer");
          }}
        >
          <label>
            取引ハッシュ・アドレス・ブロック番号
            <input
              name="search"
              type="text"
              defaultValue={search}
              maxLength={80}
              autoComplete="off"
              spellCheck={false}
              placeholder="0x… またはブロック番号"
              aria-invalid={invalid}
              aria-describedby={invalid ? "explorer-search-error" : undefined}
              onChange={() => setInvalid(false)}
            />
          </label>
          <button type="submit">検索</button>
        </form>
        {invalid && (
          <p className="error-notice" role="alert" id="explorer-search-error">
            取引ハッシュ、アドレス、またはブロック番号（10 進数・16
            進数）を入力してください。
          </p>
        )}
        {search && <Link href="/explorer">最近の取引に戻る</Link>}
      </header>
      {current?.kind === "hash" ? (
        <section
          className="explorer-card"
          aria-labelledby="explorer-detail-heading"
        >
          <h2 id="explorer-detail-heading">取引の詳細</h2>
          <TransactionDetail hash={current.value} />
        </section>
      ) : current !== null ? (
        <TransactionList filter={current} />
      ) : null}
    </div>
  );
}
