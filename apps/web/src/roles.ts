export const roles = [
  {
    path: "/user/a",
    label: "ユーザー A",
    description: "VASP A のウォレット",
    section: "ウォレット",
  },
  {
    path: "/user/b",
    label: "ユーザー B",
    description: "VASP B のウォレット",
    section: "ウォレット",
  },
  {
    path: "/vasp/a",
    label: "VASP A",
    description: "顧客と送金の管理",
    section: "事業者",
  },
  {
    path: "/vasp/b",
    label: "VASP B",
    description: "顧客と送金の管理",
    section: "事業者",
  },
  {
    path: "/issuer",
    label: "発行体（信託）",
    description: "tJPY の発行と自己勘定残高の確認",
    section: "事業者",
    demoOnly: true,
  },
  {
    path: "/consortium",
    label: "コンソーシアム",
    description: "申請、承認、実行",
    section: "ネットワーク運営",
  },
  {
    path: "/auditor",
    label: "監査者",
    description: "受付順とアドレスの確認",
    section: "監査",
  },
  {
    path: "/attacker",
    label: "外部ユーザー",
    description: "VASP 未登録のウォレット",
    section: "ウォレット",
  },
] as const;

export function visibleRoles(demo: boolean) {
  return roles.filter((role) => demo || !("demoOnly" in role));
}
