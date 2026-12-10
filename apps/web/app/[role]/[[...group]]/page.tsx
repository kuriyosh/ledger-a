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
  const path = `/${[role, ...(group ?? [])].join("/")}`;
  const selected = visibleRoles(demo).find((item) => item.path === path);
  if (!selected) notFound();
  if (role === "issuer") return <Issuer />;
  if (role === "attacker") {
    return (
      <ExternalWallet
        demo={process.env.DEMO_MODE === "true"}
        address={process.env.ATTACKER_ADDRESS}
        enabled={
          process.env.DEMO_MODE === "true" &&
          process.env.LEDGERA_APP_MODE !== "anvil"
        }
      />
    );
  }

  if (role === "auditor")
    return <Auditor demo={process.env.DEMO_MODE === "true"} />;
  if (role === "user")
    return (
      <Wallet
        key={path}
        bank={path === "/user/a" ? "a" : "b"}
        demo={process.env.DEMO_MODE === "true"}
      />
    );
  if (role === "vasp")
    return (
      <VaspAdmin
        key={path}
        bank={path === "/vasp/a" ? "a" : "b"}
        demo={process.env.DEMO_MODE === "true"}
      />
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
