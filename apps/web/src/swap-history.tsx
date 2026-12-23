"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { api } from "./api";
import {
  displayAmount,
  ErrorNotice,
  formData,
  jsonPost,
  reason,
  Section,
  Status,
  shortAddress,
} from "./ui";
import { type WalletToken, walletTokens } from "./wallet-balances";

type Balances = Record<WalletToken, string>;
export type SwapRow = {
  id: string;
  requestId: string;
  sellToken: WalletToken;
  buyToken: WalletToken;
  quote: { takerAmount: string; makerAmount: string; expiry: number };
  rate: string;
  createdAt: string;
  status: string;
  errorCode: string | null;
  txHash: string | null;
  familyName?: string;
  givenName?: string;
  customerId?: string;
};
type Overview = {
  settings: { rate: string; enabled: boolean };
  balances: Balances | null;
  swaps: SwapRow[];
};
const swapLabels: Record<string, string> = {
  pending: "VASP 承認待ち",
  submitted: "決済処理中",
  cancelled: "キャンセル済み",
};

function BalancePreview({ service, row }: { service: string; row: SwapRow }) {
  const query = useQuery({
    queryKey: [service, "swap-balances", row.id],
    queryFn: () =>
      api<{ customer: Balances; treasury: Balances }>(
        service,
        `/v1/admin/swaps/${row.id}/balances`,
      ),
    refetchInterval: 5000,
  });
  if (query.error) return <ErrorNotice error={query.error} />;
  const balances = query.data;
  if (!balances) return <p role="status">残高を確認中…</p>;
  return (
    <div className="table-scroll">
      <table aria-label="交換前後の残高">
        <thead>
          <tr>
            <th>口座</th>
            <th>通貨</th>
            <th>現在残高</th>
            <th>交換後の見込み</th>
          </tr>
        </thead>
        <tbody>
          {(["customer", "treasury"] as const).flatMap((party) =>
            walletTokens.map((token) => {
              const current = balances[party][token];
              const delta =
                token === row.sellToken
                  ? -BigInt(row.quote.takerAmount)
                  : BigInt(row.quote.makerAmount);
              const after =
                BigInt(current) + (party === "customer" ? delta : -delta);
              return (
                <tr key={`${party}-${token}`}>
                  <th scope="row">
                    {party === "customer" ? "顧客" : "自己勘定"}
                  </th>
                  <td>{token}</td>
                  <td>{displayAmount(current)}</td>
                  <td>
                    {after < 0n ? "残高不足" : displayAmount(String(after))}
                  </td>
                </tr>
              );
            }),
          )}
        </tbody>
      </table>
    </div>
  );
}

export function SwapHistory({
  service,
  rows,
  headers,
}: {
  service: string;
  rows: SwapRow[];
  headers?: HeadersInit;
}) {
  const cache = useQueryClient();
  const [expanded, setExpanded] = useState<string>();
  const decision = useMutation({
    mutationFn: ({
      id,
      action,
    }: {
      id: string;
      action: "approve" | "reject" | "cancel";
    }) =>
      api<SwapRow>(
        service,
        `/v1/${headers ? "me" : "admin"}/swaps/${id}/${action}`,
        jsonPost(undefined, headers),
      ),
    onSettled: () => cache.invalidateQueries({ queryKey: [service] }),
  });
  return (
    <>
      <ErrorNotice error={decision.error} />
      {rows.length === 0 && (
        <p className="notice">スワップ申請はありません。</p>
      )}
      <ul className="record-list">
        {rows.map((row) => (
          <li key={row.id}>
            <div className="record-title">
              <strong>
                {displayAmount(row.quote.takerAmount)} {row.sellToken} →{" "}
                {displayAmount(row.quote.makerAmount)} {row.buyToken}
              </strong>
              <Status value={row.status} label={swapLabels[row.status]} />
            </div>
            {row.customerId && (
              <p>
                顧客：{row.familyName} {row.givenName}（{row.customerId}）
              </p>
            )}
            <p>1 tUSD = {row.rate} tJPY</p>
            <p className="small-note">
              申請日時：{new Date(row.createdAt).toLocaleString("ja-JP")}{" "}
              {row.status === "pending" && (
                <>
                  {" "}
                  · 承認期限：
                  {new Date(row.quote.expiry * 1000).toLocaleString("ja-JP")}
                </>
              )}
            </p>
            <p className="small-note">
              リクエスト ID <code>{row.requestId}</code>
            </p>
            {row.txHash && (
              <Link href={`/explorer?q=${row.txHash}`}>
                取引 <code>{shortAddress(row.txHash)}</code>
              </Link>
            )}
            {row.errorCode && (
              <p className="error-notice">{reason(row.errorCode)}</p>
            )}
            {row.status === "pending" &&
              (headers ? (
                <button
                  type="button"
                  className="secondary"
                  disabled={decision.isPending}
                  onClick={() =>
                    decision.mutate({ id: row.id, action: "cancel" })
                  }
                >
                  申請をキャンセル
                </button>
              ) : (
                <>
                  {expanded === row.id && (
                    <BalancePreview service={service} row={row} />
                  )}
                  <div className="button-row">
                    <button
                      type="button"
                      className="secondary"
                      aria-expanded={expanded === row.id}
                      onClick={() =>
                        setExpanded(expanded === row.id ? undefined : row.id)
                      }
                    >
                      {expanded === row.id ? "残高を閉じる" : "交換前後の残高"}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={decision.isPending}
                      onClick={() =>
                        decision.mutate({ id: row.id, action: "reject" })
                      }
                    >
                      却下
                    </button>
                    <button
                      type="button"
                      disabled={decision.isPending}
                      onClick={() =>
                        decision.mutate({ id: row.id, action: "approve" })
                      }
                    >
                      承認して決済
                    </button>
                  </div>
                </>
              ))}
          </li>
        ))}
      </ul>
    </>
  );
}

export function SwapAdmin({ service }: { service: string }) {
  const cache = useQueryClient();
  const queryKey = [service, "admin-swaps"];
  const query = useQuery({
    queryKey,
    queryFn: () => api<Overview>(service, "/v1/admin/swaps"),
    refetchInterval: 2000,
  });
  const save = useMutation({
    mutationFn: (settings: Overview["settings"]) =>
      api(service, "/v1/admin/swaps/settings", jsonPost(settings)),
    onSuccess: () => cache.invalidateQueries({ queryKey }),
  });
  const data = query.data;
  if (!data)
    return query.error ? (
      <ErrorNotice error={query.error} />
    ) : (
      <p role="status">スワップを取得中…</p>
    );
  return (
    <>
      <Section title="スワップ設定">
        <form
          className="form-grid"
          key={`${data.settings.rate}-${data.settings.enabled}`}
          onChange={() => save.reset()}
          onSubmit={(event) => {
            const form = formData(event);
            save.mutate({
              rate: String(form.get("rate")).trim(),
              enabled: form.get("enabled") === "true",
            });
          }}
        >
          <label>
            新規申請の受付
            <select
              name="enabled"
              defaultValue={String(data.settings.enabled)}
              disabled={save.isPending}
            >
              <option value="true">受付中</option>
              <option value="false">停止中</option>
            </select>
          </label>
          <label>
            1 tUSD あたりの tJPY
            <input
              name="rate"
              inputMode="decimal"
              required
              defaultValue={data.settings.rate}
              disabled={save.isPending}
            />
          </label>
          <p className="small-note full">
            変更は新規申請にのみ適用されます。承認待ちの間は残高を拘束しません。
          </p>
          <div className="button-row full">
            <button type="submit" disabled={save.isPending}>
              設定を保存
            </button>
            {save.isSuccess && <span role="status">保存しました。</span>}
          </div>
        </form>
        <ErrorNotice error={save.error ?? query.error} />
        {data.balances && (
          <p>
            自己勘定残高：{displayAmount(data.balances.tJPY)} tJPY ·{" "}
            {displayAmount(data.balances.tUSD)} tUSD
          </p>
        )}
      </Section>
      <Section title="スワップ申請・履歴">
        <p className="small-note">顧客が支払う金額 → 顧客が受け取る金額</p>
        <SwapHistory service={service} rows={data.swaps} />
      </Section>
    </>
  );
}
