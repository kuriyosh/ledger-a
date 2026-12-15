"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, useState } from "react";
import { ChainPanel } from "./chain-panel";
import { DemoControl } from "./demo-control";
import { visibleRoles } from "./roles";

export function Dashboard({
  children,
  mode,
  demo,
  batcher,
}: {
  children: ReactNode;
  mode: string;
  demo: boolean;
  batcher?: string;
}) {
  const [query] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { staleTime: 1_000, retry: 1 } },
      }),
  );
  const pathname = usePathname();
  const explorer = pathname === "/explorer";
  const roles = visibleRoles(demo);
  const scenarioDemo = demo && mode !== "raft";
  const selected = roles.find((role) => role.path === pathname);
  const screenLabel = explorer
    ? "チェーンの検証画面"
    : pathname.startsWith("/user/") || pathname === "/attacker"
      ? "利用者向け画面"
      : pathname.startsWith("/vasp/")
        ? "VASP 管理画面"
        : `${selected?.label ?? "アプリ"}の画面`;

  return (
    <QueryClientProvider client={query}>
      <div className="workspace">
        <section className="application-pane" aria-label={screenLabel}>
          <div className="application-heading">
            <h2>{screenLabel}</h2>
            <a className="demo-panel-link" href="#demo-panel">
              画面切り替え・チェーン表示へ
            </a>
          </div>
          <div className="application-window">
            <header className="application-brand">
              <span className="brand">
                <span>ledgerA</span>
              </span>
            </header>
            <main className="role-workspace" id="role-workspace">
              {children}
            </main>
          </div>
        </section>
        <aside
          className="demo-sidebar"
          id="demo-panel"
          aria-label="デモ・検証用パネル"
        >
          <div className="demo-panel-heading">
            <h2>デモ・検証用</h2>
            <span className="environment">
              {mode === "raft" ? "Raft" : mode === "anvil" ? "Anvil" : "DevNet"}
            </span>
          </div>
          <p className="demo-caption">利用者には表示しない操作とチェーン情報</p>
          <nav className="role-nav" aria-label="表示する画面">
            <h3>画面の切り替え</h3>
            <div className="role-nav-content">
              {roles.map((role) => (
                <Link
                  key={role.path}
                  href={role.path}
                  aria-current={pathname === role.path ? "page" : undefined}
                >
                  {role.label}
                </Link>
              ))}
              <Link
                href="/explorer"
                aria-current={explorer ? "page" : undefined}
              >
                取引ビューアー
              </Link>
            </div>
          </nav>
          {scenarioDemo && <DemoControl />}
          {scenarioDemo && (
            <section
              className="demo-wallet-actions"
              aria-label="デモ用の送金・交換検証"
            >
              <h3>デモ用の送金・交換検証</h3>
              <p className="demo-caption">
                左側のフォームに入力した内容で検証します。
              </p>
              <div id="demo-transfer-actions" />
              <div id="demo-swap-actions" />
            </section>
          )}
          {scenarioDemo && (
            <section
              className="demo-wallet-actions"
              aria-label="外部ユーザーの検証"
            >
              <h3>外部ユーザーの検証</h3>
              <div id="demo-external-actions" />
            </section>
          )}
          <ChainPanel demo={scenarioDemo} batcher={batcher} />
        </aside>
      </div>
    </QueryClientProvider>
  );
}
