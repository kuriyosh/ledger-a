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

type Treasury = { issuer: string; address: string; balance: string };

export const treasuryQueryKey = (bank: "a" | "b") => ["demo", "treasury", bank];

export function DemoTreasury({ bank }: { bank: "a" | "b" }) {
  const cache = useQueryClient();
  const path = `/v1/treasury/${bank}`;
  const queryKey = treasuryQueryKey(bank);
  const intent = useRef<{ amount: string; key: string }>(undefined);
  const treasury = useQuery({
    queryKey,
    queryFn: () => api<Treasury>("demo", path),
    refetchInterval: 2_000,
  });
  const issue = useMutation({
    mutationFn: ({ amount, key }: { amount: string; key: string }) =>
      api<{ txHash: string }>(
        "demo",
        `${path}/issue`,
        jsonPost({ amount: baseAmount(amount) }, { "Idempotency-Key": key }),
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
    <Section title="tJPY の発行と自己勘定">
      {treasury.data && (
        <dl className="form-grid">
          <dt>tJPY 発行体</dt>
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
          <dt>残高</dt>
          <dd>{displayAmount(treasury.data.balance)} tJPY</dd>
        </dl>
      )}
      <form
        className="form-grid"
        onSubmit={(event) => {
          const data = formData(event);
          if (issue.isPending) return;
          const amount = String(data.get("amount"));
          if (intent.current?.amount !== amount)
            intent.current = { amount, key: browserKey() };
          issue.mutate(intent.current);
        }}
      >
        <label>
          発行額（tJPY）
          <input name="amount" inputMode="decimal" required />
        </label>
        <div className="button-row full">
          <button type="submit" disabled={issue.isPending || !treasury.data}>
            自己勘定に発行する
          </button>
        </div>
      </form>
      {issue.data && (
        <p role="status">
          発行完了 <code>{shortAddress(issue.data.txHash)}</code>
        </p>
      )}
      <ErrorNotice error={treasury.error ?? issue.error} />
    </Section>
  );
}
