"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, useState } from "react";
import { ChainPanel } from "./chain-panel";
import { visibleRoles } from "./roles";

export function Dashboard({
  children,
  demo,
  network,
}: {
  network: "OP Stack · Local" | "OP Stack · Sepolia" | "OP Stack";
  children: ReactNode;
  demo: boolean;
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
  const selected = roles.find((role) => role.path === pathname);
  const screenLabel = explorer
    ? "チェーンの検証画面"
    : pathname.startsWith("/user/")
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
            <span className="environment">{network}</span>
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
          <ChainPanel />
        </aside>
      </div>
    </QueryClientProvider>
  );
}
