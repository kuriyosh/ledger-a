import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Dashboard } from "../src/dashboard";
import "./globals.css";

export const metadata: Metadata = {
  title: "ledgerA",
  description: "決済ネットワークのデモ画面",
};

export const dynamic = "force-dynamic";

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="ja">
      <body>
        <a className="skip-link" href="#role-workspace">
          アプリ画面へ
        </a>
        <Dashboard
          demo={process.env.DEMO_MODE === "true"}
          network={
            process.env.LEDGERA_NETWORK === "op-local"
              ? "OP Stack · Local"
              : process.env.LEDGERA_NETWORK === "op"
                ? "OP Stack · Sepolia"
                : "OP Stack"
          }
        >
          {children}
        </Dashboard>
      </body>
    </html>
  );
}
