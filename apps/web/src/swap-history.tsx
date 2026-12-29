"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { api } from "./api";
import { browserKey } from "./browser";
import {
  baseAmount,
  displayAmount,
  ErrorNotice,
  formData,
  jsonPost,
  reason,
  Section,
  Status,
  shortAddress,
} from "./ui";
import type { ExchangeToken } from "./wallet-balances";

type Balances = Record<ExchangeToken, string>;
export type SwapRow = {
  id: string;
  requestId: string;
  sellToken: ExchangeToken;
  buyToken: ExchangeToken;
  quote: {
    takerAmount: string;
    makerAmount: string;
    expiry: number;
    vaspId: number;
    recipient: string;
    taker: string;
  };
  settledIn: string | null;
  settledOut: string | null;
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
  settings: { rate: string; enabled: boolean; validUntil: number };
  balances: Balances | null;
  swaps: SwapRow[];
};
export function SwapHistory({ rows }: { rows: SwapRow[] }) {
  return (
    <>
      {rows.length === 0 && (
        <p className="notice">両替・異通貨送金の履歴はありません。</p>
      )}
      <ul className="record-list">
        {rows.map((row) => (
          <li key={row.id}>
            <div className="record-title">
              <strong>
                {displayAmount(row.settledIn ?? row.quote.takerAmount)}{" "}
                {row.sellToken} →{" "}
                {displayAmount(row.settledOut ?? row.quote.makerAmount)}{" "}
                {row.buyToken}
              </strong>
              <Status
                value={row.status}
                label={row.status === "submitted" ? "処理中" : undefined}
              />
            </div>
            {row.customerId && (
              <p>
                顧客：{row.familyName} {row.givenName}（{row.customerId}）
              </p>
            )}
            <p>
              両替事業者 ID：{row.quote.vaspId} · 受取人：
              {row.quote.recipient === row.quote.taker ? (
                "本人"
              ) : (
                <code>{row.quote.recipient}</code>
              )}
            </p>
            <p className="small-note">
              申請日時：{new Date(row.createdAt).toLocaleString("ja-JP")}{" "}
              {row.status === "submitted" && (
                <>
                  {" "}
                  · 有効期限：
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
          </li>
        ))}
      </ul>
    </>
  );
}

export function SwapAdmin({ service }: { service: string }) {
  const cache = useQueryClient();
  const [active, setActive] = useState<boolean>();
  const queryKey = [service, "admin-swaps"];
  const query = useQuery({
    queryKey,
    queryFn: () => api<Overview>(service, "/v1/admin/swaps"),
    refetchInterval: 2000,
  });
  const save = useMutation({
    mutationFn: (input: {
      rate: string;
      enabled: boolean;
      allowance: string;
      requestId: string;
    }) =>
      api(
        service,
        "/v1/admin/swaps/settings",
        jsonPost({
          ...input,
          allowance: input.enabled ? baseAmount(input.allowance) : "0",
        }),
      ),
    onSuccess: () => cache.invalidateQueries({ queryKey }),
  });
  const data = query.data;
  if (!data)
    return query.error ? (
      <ErrorNotice error={query.error} />
    ) : (
      <p role="status">両替を取得中…</p>
    );
  return (
    <>
      <Section title="両替設定">
        <form
          className="form-grid"
          key={`${data.settings.rate}-${data.settings.enabled}`}
          onChange={() => save.reset()}
          onSubmit={(event) => {
            const form = formData(event);
            save.mutate({
              rate: String(form.get("rate")).trim(),
              requestId: browserKey(),
              allowance: String(form.get("allowance") || "0"),
              enabled: form.get("enabled") === "true",
            });
          }}
        >
          <label>
            新規申請の受付
            <select
              name="enabled"
              value={String(active ?? data.settings.enabled)}
              onChange={(event) => setActive(event.target.value === "true")}
              disabled={save.isPending}
            >
              <option value="true">受付中</option>
              <option value="false">停止中</option>
            </select>
          </label>
          <label>
            1 USDLA あたりの JPYLA
            <input
              name="rate"
              inputMode="decimal"
              required
              defaultValue={data.settings.rate}
              disabled={save.isPending}
            />
          </label>
          <label>
            各通貨の在庫承認枠（通貨単位）
            <input
              name="allowance"
              inputMode="decimal"
              disabled={save.isPending || !(active ?? data.settings.enabled)}
              required
            />
          </label>
          <p className="small-note full">
            登録すると24時間、設定レートと承認枠の範囲で自動約定します。1 Mock
            USDC は 1 USDLA として扱います。停止時は承認枠をゼロにします。
            {data.settings.enabled && (
              <>
                有効期限：
                {new Date(data.settings.validUntil * 1000).toLocaleString(
                  "ja-JP",
                )}
              </>
            )}
          </p>
          <div className="button-row full">
            <button type="submit" disabled={save.isPending}>
              交換条件を登録
            </button>
            {save.isSuccess && <span role="status">保存しました。</span>}
          </div>
        </form>
        <ErrorNotice error={save.error ?? query.error} />
        {data.balances && (
          <p>
            自己勘定残高：{displayAmount(data.balances.JPYLA)} JPYLA ·{" "}
            {displayAmount(data.balances.USDLA)} USDLA ·{" "}
            {displayAmount(data.balances.mockUsdc)} Mock USDC
          </p>
        )}
      </Section>
      <Section title="顧客の両替・異通貨送金履歴">
        <p className="small-note">顧客が支払う金額 → 受取人が受け取る金額</p>
        <SwapHistory rows={data.swaps} />
      </Section>
    </>
  );
}
