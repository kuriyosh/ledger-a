"use client";

import { type ReactNode, useState } from "react";
import { copyText } from "./browser";
import { displayAmount, ErrorNotice, Section, shortAddress } from "./ui";

export const walletTokens = ["tJPY", "tUSD"] as const;
export const exchangeTokens = [...walletTokens, "mockUsdc"] as const;
export type ExchangeToken = (typeof exchangeTokens)[number];
export type WalletToken = (typeof walletTokens)[number];

export function WalletBalances({
  balances,
  address,
  error,
  children,
}: {
  balances?: Record<ExchangeToken, string>;
  address?: string;
  error?: unknown;
  children?: ReactNode;
}) {
  const [showFullAddress, setShowFullAddress] = useState(false);
  return (
    <Section title="残高">
      <div className="balance-grid">
        {exchangeTokens.map((symbol) => (
          <div key={symbol}>
            <span>{symbol === "mockUsdc" ? "Mock USDC" : symbol}</span>
            <strong>{displayAmount(balances?.[symbol])}</strong>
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
