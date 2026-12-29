"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { api } from "./api";
import {
  displayAmount,
  ErrorNotice,
  Section,
  Status,
  shortAddress,
} from "./ui";
import { type WalletToken, walletTokens } from "./wallet-balances";

type Overview = {
  issuer: string;
  token: string;
  blockNumber: string;
  totalSupply: string;
  treasuries: Record<
    "a" | "b",
    { address: string; minted: string; balance: string }
  >;
  issues: {
    vasp: "a" | "b";
    amount: string;
    status: "pending" | "submitted" | "confirmed" | "failed";
    txHash: string;
    included: boolean;
  }[];
};

const issueStatusLabels = {
  pending: "取り込み待ち",
  submitted: "確定待ち",
  confirmed: "確定済み",
  failed: "失敗",
};

export function Issuer() {
  const [token, setToken] = useState<WalletToken>("JPYLA");
  const overview = useQuery({
    queryKey: ["demo", "issuer", token],
    queryFn: () => api<Overview>("demo", `/v1/issuer/overview?token=${token}`),
    refetchInterval: 2_000,
  });
  const data = overview.data;

  return (
    <section className="role-picker">
      <h1>発行体（信託）</h1>
      <fieldset className="button-row section-selector">
        <legend className="visually-hidden">表示通貨</legend>
        {walletTokens.map((symbol) => (
          <button
            key={symbol}
            type="button"
            className="secondary"
            aria-pressed={token === symbol}
            onClick={() => setToken(symbol)}
          >
            {symbol}
          </button>
        ))}
      </fieldset>
      {overview.isPending && (
        <p className="notice" role="status">
          発行状況を取得中…
        </p>
      )}
      <ErrorNotice error={overview.error} />
      {data && (
        <>
          <Section title={`${token} の発行状況`}>
            <dl className="form-grid">
              <dt>総供給量</dt>
              <dd>
                <strong>
                  {displayAmount(data.totalSupply)} {token}
                </strong>
              </dd>
              <dt>発行体アドレス</dt>
              <dd>
                <code title={data.issuer}>{shortAddress(data.issuer)}</code>
              </dd>
              <dt>トークンアドレス</dt>
              <dd>
                <code title={data.token}>{shortAddress(data.token)}</code>
              </dd>
            </dl>
            <p className="small-note">L2 ブロック {data.blockNumber} 時点</p>
          </Section>
          <Section title="VASP 別の累計発行額と自己勘定残高">
            <div className="table-scroll">
              <table aria-label={`VASP 別の ${token} 発行額と残高`}>
                <thead>
                  <tr>
                    <th scope="col">発行先</th>
                    <th scope="col">累計発行額</th>
                    <th scope="col">自己勘定残高</th>
                    <th scope="col">自己勘定アドレス</th>
                  </tr>
                </thead>
                <tbody>
                  {(["a", "b"] as const).map((vasp) => {
                    const treasury = data.treasuries[vasp];
                    return (
                      <tr key={vasp}>
                        <th scope="row">VASP {vasp.toUpperCase()}</th>
                        <td>
                          {displayAmount(treasury.minted)} {token}
                        </td>
                        <td>
                          {displayAmount(treasury.balance)} {token}
                        </td>
                        <td>
                          <Link
                            href={`/explorer?q=${treasury.address}`}
                            title={treasury.address}
                          >
                            <code>{shortAddress(treasury.address)}</code>
                          </Link>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="small-note">
              累計発行額は、デモで発行が確定した金額の合計です。顧客に入金すると、自己勘定残高だけが減ります。
            </p>
          </Section>
          <Section title={`デモでの ${token} 発行履歴`}>
            {data.issues.length === 0 ? (
              <p className="notice">
                VASP の自己勘定への発行はまだありません。
              </p>
            ) : (
              <div className="table-scroll">
                <table aria-label={`直近の ${token} 発行`}>
                  <thead>
                    <tr>
                      <th scope="col">発行先</th>
                      <th scope="col">発行額</th>
                      <th scope="col">状態</th>
                      <th scope="col">取引</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.issues.map((issue) => (
                      <tr key={issue.txHash}>
                        <th scope="row">VASP {issue.vasp.toUpperCase()}</th>
                        <td>
                          {displayAmount(issue.amount)} {token}
                        </td>
                        <td>
                          <Status
                            value={issue.status}
                            label={
                              issue.status === "submitted" && !issue.included
                                ? "再取り込み待ち"
                                : issueStatusLabels[issue.status]
                            }
                          />
                        </td>
                        <td>
                          {issue.included ? (
                            <Link
                              href={`/explorer?q=${issue.txHash}`}
                              title={issue.txHash}
                            >
                              <code>{shortAddress(issue.txHash)}</code>
                            </Link>
                          ) : (
                            <code title={issue.txHash}>
                              {shortAddress(issue.txHash)}
                            </code>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
        </>
      )}
    </section>
  );
}
