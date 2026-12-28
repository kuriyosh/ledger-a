"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { ApiError, api } from "./api";
import { browserKey } from "./browser";
import {
  baseAmount,
  displayAmount,
  ErrorNotice,
  formData,
  jsonPost,
  Section,
  shortAddress,
} from "./ui";
import { type WalletToken, walletTokens } from "./wallet-balances";

type Treasury = {
  issuer: string;
  address: string;
  balances: Record<WalletToken, string>;
};
type Issue = { token: string; amount: string; key: string };

export const treasuryQueryKey = (bank: "a" | "b") => ["demo", "treasury", bank];

export function DemoTreasury({ bank }: { bank: "a" | "b" }) {
  const cache = useQueryClient();
  const path = `/v1/treasury/${bank}`;
  const queryKey = treasuryQueryKey(bank);
  const intent = useRef<Issue>(undefined);
  const treasury = useQuery({
    queryKey,
    queryFn: () => api<Treasury>("demo", path),
    refetchInterval: 2_000,
  });
  const issue = useMutation({
    mutationFn: ({ token, amount, key }: Issue) =>
      api<{ txHash: string; status: "submitted" | "confirmed" }>(
        "demo",
        `${path}/issue`,
        jsonPost({ token, amount: baseAmount(amount), requestId: key }),
      ),
    onSuccess: () => {
      intent.current = undefined;
      return cache.invalidateQueries({ queryKey });
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === "MINT_FAILED")
        intent.current = undefined;
    },
  });

  return (
    <Section title="発行と自己勘定">
      {treasury.data && (
        <dl className="form-grid">
          <dt>発行体</dt>
          <dd>
            <code title={treasury.data.issuer}>
              {shortAddress(treasury.data.issuer)}
            </code>
          </dd>
          <dt>VASP {bank.toUpperCase()} の自己勘定</dt>
          <dd>
            <code title={treasury.data.address}>
              {shortAddress(treasury.data.address)}
            </code>
          </dd>
          <dt>自己勘定残高（確定済み）</dt>
          <dd>
            {walletTokens.map((token) => (
              <div key={token}>
                {displayAmount(treasury.data?.balances[token])} {token}
              </div>
            ))}
          </dd>
        </dl>
      )}
      <form
        className="form-grid"
        onSubmit={(event) => {
          const data = formData(event);
          if (issue.isPending) return;
          const token = String(data.get("token"));
          const amount = String(data.get("amount"));
          if (
            intent.current?.token !== token ||
            intent.current.amount !== amount
          )
            intent.current = { token, amount, key: browserKey() };
          issue.mutate(intent.current);
        }}
      >
        <label>
          発行通貨
          <select name="token" disabled={issue.isPending}>
            {walletTokens.map((token) => (
              <option key={token}>{token}</option>
            ))}
          </select>
        </label>
        <label>
          発行額
          <input
            name="amount"
            inputMode="decimal"
            disabled={issue.isPending}
            required
          />
        </label>
        <div className="button-row full">
          <button type="submit" disabled={issue.isPending || !treasury.data}>
            自己勘定に発行する
          </button>
        </div>
      </form>
      {issue.data && (
        <p role="status">
          {issue.data.status === "confirmed"
            ? "発行確定"
            : "発行受付済み（確定状況は発行履歴で確認）"}
          ：{issue.variables.amount} {issue.variables.token}{" "}
          <code>{shortAddress(issue.data.txHash)}</code>
        </p>
      )}
      <ErrorNotice error={treasury.error ?? issue.error} />
    </Section>
  );
}
