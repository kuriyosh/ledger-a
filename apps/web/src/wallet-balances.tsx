"use client";

import { type ReactNode, useState } from "react";
import { copyText } from "./browser";
import { displayAmount, ErrorNotice, Section, shortAddress } from "./ui";

export const walletTokens = ["JPYLA", "USDLA"] as const;
export const exchangeTokens = [...walletTokens, "mockUsdc"] as const;
export type ExchangeToken = (typeof exchangeTokens)[number];
export type WalletToken = (typeof walletTokens)[number];

export type WalletSummary = Record<ExchangeToken, string> & {
  settlementBlock: string;
  funds: Record<
    WalletToken,
    { reserved: string; frozen: string; available: string } | null
  >;
};

export function WalletBalances({
  balances,
  address,
  error,
  children,
}: {
  balances?: WalletSummary;
  address?: string;
  error?: unknown;
  children?: ReactNode;
}) {
  const [showFullAddress, setShowFullAddress] = useState(false);
  return (
    <Section title="確定済み残高">
      {balances && (
        <p className="small-note">
          L2 ブロック {balances.settlementBlock} 時点。L2
          で実行済みの入金を含みます。
        </p>
      )}
      <div className="balance-grid">
        {exchangeTokens.map((symbol) => (
          <div key={symbol}>
            <span>{symbol === "mockUsdc" ? "Mock USDC" : symbol}</span>
            <strong>{displayAmount(balances?.[symbol])}</strong>
            {balances &&
              symbol !== "mockUsdc" &&
              (balances.funds[symbol] ? (
                <p className="small-note">
                  凍結 {displayAmount(balances.funds[symbol].frozen)} ／
                  送金予約 {displayAmount(balances.funds[symbol].reserved)}
                  <br />
                  差引残高 {displayAmount(balances.funds[symbol].available)}
                </p>
              ) : (
                <p className="small-note">送金予約を照合中</p>
              ))}
          </div>
        ))}
      </div>
      {address && (
        <div className="button-row address-row">
          <code title={address}>
            {showFullAddress ? address : shortAddress(address)}
          </code>
          <button
            type="button"
            className="secondary"
            onClick={async () => {
              if (!(await copyText(address))) setShowFullAddress(true);
            }}
          >
            アドレスをコピー
          </button>
        </div>
      )}
      {children}
      <ErrorNotice error={error} />
    </Section>
  );
}
