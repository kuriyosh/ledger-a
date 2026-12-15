import { notFound } from "next/navigation";
import { Auditor } from "../../../src/auditor";
import { ExternalWallet } from "../../../src/enforcement-demo";
import { Issuer } from "../../../src/issuer";
import { Consortium, VaspAdmin } from "../../../src/management";
import { visibleRoles } from "../../../src/roles";
import { Wallet } from "../../../src/wallet";

export default async function RolePage({
  params,
}: {
  params: Promise<{ role: string; group?: string[] }>;
}) {
  const { role, group } = await params;
  const demo = process.env.DEMO_MODE === "true";
  const scenarioDemo = demo && process.env.LEDGERA_APP_MODE !== "raft";
  const path = `/${[role, ...(group ?? [])].join("/")}`;
  const selected = visibleRoles(demo).find((item) => item.path === path);
  if (!selected) notFound();
  if (role === "issuer") return <Issuer />;
  if (role === "attacker") {
    return (
      <ExternalWallet
        demo={scenarioDemo}
        address={process.env.ATTACKER_ADDRESS}
        enabled={scenarioDemo && process.env.LEDGERA_APP_MODE !== "anvil"}
      />
    );
  }

  if (role === "auditor") return <Auditor demo={scenarioDemo} />;
  if (role === "user")
    return (
      <Wallet
        key={path}
        bank={path === "/user/a" ? "a" : "b"}
        demo={scenarioDemo}
      />
    );
  if (role === "vasp")
    return (
      <VaspAdmin key={path} bank={path === "/vasp/a" ? "a" : "b"} demo={demo} />
    );
  if (role === "consortium") return <Consortium />;
  return (
    <section className="role-picker">
      <p className="section-label">{selected.section}</p>
      <h1>{selected.label}</h1>
      <p className="notice" role="status">
        {selected.description}の画面は準備中です。
      </p>
    </section>
  );
}
