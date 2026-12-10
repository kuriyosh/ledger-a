"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { api } from "./api";
import { explorerHref } from "./transactions";
import { displayAmount, ErrorNotice, reason, Section, Status } from "./ui";

type Transfer = {
  id: string;
  customerId: string;
  walletAddress: string | null;
  counterpartyAddress: string;
  direction: "in" | "out";
  token: string;
  amount: string;
  status: string;
  txHash: string | null;
  errorCode: string | null;
  createdAt: string;
};

export function TransferHistory({ service }: { service: string }) {
  const [cursors, setCursors] = useState<string[]>([]);
  const before = cursors.at(-1);
  const list = useQuery({
    queryKey: [service, "transfers", before],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ limit: "12" });
      if (before) params.set("before", before);
      return api<{ transfers: Transfer[]; nextCursor: string | null }>(
        service,
        `/v1/admin/transfers?${params}`,
        { signal },
      );
    },
    refetchInterval: 2_000,
  });
  const next = list.data?.nextCursor;

  return (
    <Section title="送金履歴">
      {list.isPending && <p role="status">履歴を取得中…</p>}
      {list.data?.transfers.length === 0 && (
        <p className="notice">送金・入金の記録がありません。</p>
      )}
      <ErrorNotice error={list.error} />
      <ul className="record-list">
        {list.data?.transfers.map((row) => {
          const incoming = row.direction === "in";
          const from = incoming ? row.counterpartyAddress : row.walletAddress;
          const to = incoming ? row.walletAddress : row.counterpartyAddress;
          const error = reason(row.errorCode);
          return (
            <li key={row.id}>
              <div className="record-title">
                <strong>
                  {incoming ? "入金" : "送金"} {displayAmount(row.amount)}{" "}
                  {row.token}
                </strong>
                <Status
                  value={row.status}
                  label={
                    row.status === "confirmed" ? "L2 取り込み済み" : undefined
                  }
                />
              </div>
              <p className="small-note">
                <time dateTime={row.createdAt}>
                  {new Date(row.createdAt).toLocaleString("ja-JP")}
                </time>
                {" · 顧客 "}
                <code>{row.customerId}</code>
              </p>
              <dl className="detail-pairs">
                <div>
                  <dt>送金元</dt>
                  <dd>
                    <code>{from ?? "—"}</code>
                  </dd>
                </div>
                <div>
                  <dt>送金先</dt>
                  <dd>
                    <code>{to ?? "—"}</code>
                  </dd>
                </div>
                {row.txHash && (
                  <div className="full">
                    <dt>取引ハッシュ</dt>
                    <dd>
                      <Link href={explorerHref(row.txHash)}>
                        <code>{row.txHash}</code>
                      </Link>
                    </dd>
                  </div>
                )}
              </dl>
              {error && <p className="error-notice">{error}</p>}
            </li>
          );
        })}
      </ul>
      {(before || next) && (
        <nav className="button-row" aria-label="送金履歴のページ">
          <button
            type="button"
            className="secondary"
            disabled={!before}
            onClick={() => setCursors((previous) => previous.slice(0, -1))}
          >
            前へ
          </button>
          <button
            type="button"
            className="secondary"
            disabled={!next}
            onClick={() => {
              if (next) setCursors((previous) => [...previous, next]);
            }}
          >
            次へ
          </button>
        </nav>
      )}
    </Section>
  );
}
