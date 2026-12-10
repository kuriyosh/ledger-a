"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { api } from "./api";
import {
  displayAmount,
  ErrorNotice,
  Section,
  Status,
  shortAddress,
} from "./ui";

type Overview = {
  issuer: string;
  token: string;
  blockNumber: string;
  totalSupply: string;
  treasuries: Record<"a" | "b", { address: string; balance: string }>;
  issues: {
    vasp: "a" | "b";
    amount: string;
    status: "pending" | "confirmed" | "failed";
    txHash: string;
    included: boolean;
  }[];
};

const issueStatusLabels = {
  pending: "取り込み待ち",
  confirmed: "L2 取り込み済み",
  failed: "失敗",
};

export function Issuer() {
  const overview = useQuery({
    queryKey: ["demo", "issuer"],
    queryFn: () => api<Overview>("demo", "/v1/issuer/overview"),
    refetchInterval: 2_000,
  });
  const data = overview.data;

  return (
    <section className="role-picker">
      <h1>発行体（信託）</h1>
      {overview.isPending && (
        <p className="notice" role="status">
          発行状況を取得中…
        </p>
      )}
      <ErrorNotice error={overview.error} />
      {data && (
        <>
          <Section title="tJPY の発行状況">
            <dl className="form-grid">
              <dt>総供給量</dt>
              <dd>
                <strong>{displayAmount(data.totalSupply)} tJPY</strong>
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
          <Section title="VASP の自己勘定残高">
            <ul className="record-list">
              {(["a", "b"] as const).map((vasp) => {
                const treasury = data.treasuries[vasp];
                return (
                  <li key={vasp}>
                    <div className="record-title">
                      <strong>VASP {vasp.toUpperCase()}</strong>
                      <strong>{displayAmount(treasury.balance)} tJPY</strong>
                    </div>
                    <Link
                      href={`/explorer?q=${treasury.address}`}
                      title={treasury.address}
                    >
                      <code>{shortAddress(treasury.address)}</code>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </Section>
          <Section title="デモでの発行履歴">
            {data.issues.length === 0 ? (
              <p className="notice">
                VASP の自己勘定への発行はまだありません。
              </p>
            ) : (
              <div className="table-scroll">
                <table aria-label="直近の tJPY 発行">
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
                        <td>{displayAmount(issue.amount)} tJPY</td>
                        <td>
                          <Status
                            value={issue.status}
                            label={issueStatusLabels[issue.status]}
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
