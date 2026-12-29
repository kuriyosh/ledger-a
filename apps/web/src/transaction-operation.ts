import type { ChainTransaction } from "./transactions";

type Transaction = Pick<ChainTransaction, "kind" | "call">;
type Field = { label: string; value: string; address?: boolean };
type Operation = {
  title: string;
  description: string;
  fields: Field[];
  senderRole?: string;
};

const kinds: Record<string, [string, string]> = {
  TOKEN_TRANSFER: ["トークンの送金", "指定した宛先へトークンを送る操作です。"],
  TOKEN_MINT: [
    "トークンの発行",
    "指定したアドレスにトークンを発行する操作です。",
  ],
  TOKEN_BURN: [
    "トークンの償却",
    "トークンを消却し、発行総量を減らす操作です。",
  ],
  SWAP: [
    "トークンの交換",
    "見積もりに従い、2 種類のトークンを交換する操作です。",
  ],
  REGISTRY_UPDATE: [
    "アカウント・VASP 情報の変更",
    "チェーン上の登録情報を変更する操作です。",
  ],
  SAFE_APPROVE: [
    "コンソーシアム決議への承認",
    "構成員が決議に承認を付ける操作です。決議の実行は別の取引です。",
  ],
  SAFE_EXECUTE: [
    "コンソーシアム決議の実行",
    "複数の構成員が承認した決議を実行する操作です。",
  ],
  CONTRACT_DEPLOY: [
    "スマートコントラクトの作成",
    "新しいスマートコントラクトをチェーンに配置する操作です。",
  ],
};

const registryOperations: Record<string, [string, string, string?]> = {
  setVaspPermissions: [
    "事業者権限の設定",
    "顧客管理と両替の権限を事業者ごとに設定します。",
  ],
  registerLedgerAccount: [
    "顧客口座・自己勘定の登録",
    "署名鍵に対応する専用口座を作成し、資産の保有先として登録します。",
  ],
  registerAccount: [
    "アカウントの登録",
    "対象アドレスを自社のアカウントとして有効にする操作です。",
    "登録対象",
  ],
  registerOperatorAccount: [
    "運営・代理送信アカウントの登録",
    "運営または代理送信に使うアドレスを登録する操作です。",
    "登録対象",
  ],
  suspendAccount: [
    "アカウントの停止",
    "対象アカウントの通常のトークン送受信を止める操作です。保有残高は変わりません。",
    "停止対象",
  ],
  reinstateAccount: [
    "アカウントの停止解除",
    "停止中のアカウントを有効に戻す操作です。",
    "停止解除の対象",
  ],
  revokeAccount: [
    "アカウント登録の失効",
    "対象アカウントの登録を失効させる操作です。",
    "失効対象",
  ],
  renewAccount: [
    "アカウントの有効期限の更新",
    "対象アカウントの登録期限を更新する操作です。",
    "更新対象",
  ],
  blockAccount: [
    "アカウントの遮断",
    "コンソーシアムが対象アカウントの通常の取引を止める操作です。",
    "遮断対象",
  ],
  unblockAccount: [
    "アカウントの遮断解除",
    "対象アドレスをブロックリストから外します。本人確認の登録状態は変わりません。",
    "遮断解除の対象",
  ],
  registerVasp: [
    "VASP の登録",
    "事業者と、その管理者・署名者を登録する操作です。",
  ],
  setVaspStatus: [
    "VASP の状態変更",
    "事業者の有効・停止の状態を変更する操作です。",
  ],
  setVaspKeys: [
    "VASP の管理者・署名者の変更",
    "事業者の管理者と、トラベルルールの署名者を変更する操作です。",
  ],
  setVaspEndpoint: [
    "VASP の接続先の変更",
    "事業者間で情報を交換する接続先を変更する操作です。",
  ],
  enableEnforcement: [
    "チェーンの取引制限の有効化",
    "実行層でアドレスの登録状態を検証する規則を有効にする操作です。",
  ],
  transferConsortium: [
    "コンソーシアム管理先の変更",
    "登録情報を管理するコンソーシアムのアドレスを変更する操作です。",
  ],
};

export function transactionOperation(tx: Transaction): Operation {
  const calls = tx.call?.inner ?? (tx.call ? [tx.call] : []);
  const registry = calls.find(
    (call) => call.contract === "KycRegistry" || call.contract === "Blocklist",
  );
  if (registry) {
    const args = registry.args ?? {};
    const spec = registryOperations[registry.function];
    const fields: Field[] = [];
    if (typeof args.signer === "string")
      fields.push({ label: "署名鍵", value: args.signer, address: true });
    if (typeof args.account === "string")
      fields.push({
        label: spec?.[2] ?? "対象アカウント",
        value: args.account,
        address: true,
      });
    if (typeof args.vaspId === "string" || typeof args.vaspId === "number")
      fields.push({ label: "対象 VASP", value: `VASP ${args.vaspId}` });
    if (
      registry.function === "renewAccount" &&
      typeof args.validUntil === "string"
    ) {
      const date = new Date(Number(args.validUntil) * 1000);
      if (!Number.isNaN(date.getTime()))
        fields.push({
          label: "登録の有効期限",
          value:
            args.validUntil === "0"
              ? "無期限"
              : `${date.toLocaleString("ja-JP", { timeZone: "UTC" })} UTC`,
        });
    }
    if (typeof args.newConsortium === "string")
      fields.push({
        label: "新しい管理先",
        value: args.newConsortium,
        address: true,
      });
    let title = spec?.[0] ?? `登録情報の変更（${registry.function}）`;
    if (registry.function === "registerLedgerAccount") {
      if (String(args.kind) === "1") title = "顧客口座の登録";
      if (String(args.kind) === "2") title = "自己勘定の登録";
    }
    if (registry.function === "setVaspStatus") {
      if (String(args.status) === "1") title = "VASP の有効化";
      if (String(args.status) === "2") title = "VASP の停止";
    }
    return {
      title,
      description: spec?.[1] ?? "チェーン上の登録情報を変更する操作です。",
      fields,
      senderRole:
        tx.call?.contract === "KycRegistry" &&
        [
          "registerAccount",
          "registerLedgerAccount",
          "suspendAccount",
          "reinstateAccount",
          "revokeAccount",
          "renewAccount",
          "setVaspEndpoint",
        ].includes(registry.function)
          ? "VASP 管理者"
          : undefined,
    };
  }

  if (calls.some((c) => c.function === "setTerms"))
    return {
      title: "交換条件の登録",
      description:
        "事業者が通貨ペアごとのレートと在庫の承認枠を設定する操作です。",
      fields: [],
    };
  if (calls.some((c) => c.function === "exchangeTransfer"))
    return {
      title: "異通貨送金",
      description: "両替した通貨を指定した受取人に送る操作です。",
      fields: [],
    };
  const [title, description] = kinds[tx.kind] ?? [
    tx.call ? `${tx.call.contract}.${tx.call.function}` : "その他の取引",
    "実行内容は、呼び出しデータとイベントで確認できます。",
  ];
  const fields: Field[] = [];
  const transfer = calls.find((call) =>
    ["transfer", "transferFrom", "forcedTransfer", "mint"].includes(
      call.function,
    ),
  );
  if (typeof transfer?.args?.to === "string")
    fields.push({
      label: tx.kind === "TOKEN_MINT" ? "発行先" : "送金先",
      value: transfer.args.to,
      address: true,
    });
  if (transfer?.function === "forcedTransfer")
    return {
      title: "トークンの強制移転",
      description: "管理権限で指定したアドレス間のトークンを移す操作です。",
      fields,
    };
  return { title, description, fields };
}
