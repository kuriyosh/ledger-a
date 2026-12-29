import type { ReactNode } from "react";
import { ApiError } from "./api";

const labels: Record<string, string> = {
  pending: "審査中",
  registering: "登録処理中",
  provisional: "仮承認（確定待ち）",
  approved: "承認済み",
  rejected: "却下",
  created: "受付済み",
  submitted: "送信済み",
  confirmed: "完了",
  executable: "実行可能",
  executed: "実行済み",
  failed: "失敗",
  cancelling: "取り下げ中",
  cancelled: "取り下げ済み",
  tr_pending: "相手 VASP が確認中",
  tr_approved: "相手 VASP が承認",
  tr_rejected: "相手 VASP が却下",
  tr_expired: "相手 VASP の承認期限切れ",
  quoted: "見積もり済み",
  expired: "期限切れ",
  open: "未対応",
  freeze_requested: "凍結申請中",
  frozen: "凍結済み",
  closed: "閉鎖",
  suspended: "停止中",
  unregistered: "未登録",
  blocked: "遮断",
  revoked: "失効",
};

const reasons: Record<string, string> = {
  SWAP_UNAVAILABLE: "この事業者の交換条件は有効ではありません。",
  QUOTE_CHANGED:
    "交換レートが指定条件を外れました。見積もりを取り直してください。",
  INSUFFICIENT_ALLOWANCE: "事業者の在庫の承認枠が不足しています。",
  TRAVEL_RULE_REJECTED: "受取側の承認を取得できませんでした。",
  INSUFFICIENT_BALANCE: "残高が不足しています。",
  INSUFFICIENT_TREASURY_BALANCE: "VASP の自己勘定残高が不足しています。",
  TREASURY_UNAVAILABLE: "VASP の自己勘定が有効ではありません。",
  FORWARD_REQUEST_EXPIRED: "決済の有効期限が切れました。",
  INVALID_NONCE: "別の取引が先に処理されました。再申請してください。",
  REVERTED: "決済に失敗し、交換は取り消されました。",
  INSUFFICIENT_AVAILABLE_BALANCE: "利用可能な残高が不足しています。",
  ACCOUNT_FROZEN: "口座が凍結されています。",
  ACCOUNT_NOT_ELIGIBLE: "口座が有効ではありません。",
  EXCLUDED: "取引は実行前に除外されました。",
  EXECUTION_REVERTED: "事前実行で取引が拒否されました。",
  SignerNotAllowed: "あなたのアドレスは現在取引できません。",
  AccountNotEligible: "相手、またはあなたのアドレスは取引できません。",
  QuoteExpired: "見積もりの有効期限が切れました。",
  QUOTE_EXPIRED: "見積もりの有効期限が切れました。",
  AccountFrozen: "このトークンは現在動かせません。",
  EnforcedPause: "このトークンは現在動かせません。",
  OPERATION_IN_PROGRESS: "別の操作が進行中です。",
  UNAUTHORIZED: "ログインを確認してください。",
};

export function Status({ value, label }: { value: string; label?: string }) {
  return (
    <span className="status" data-status={value}>
      {label ?? labels[value] ?? value}
    </span>
  );
}

export function ErrorNotice({ error }: { error: unknown }) {
  if (!error) return null;
  const message =
    error instanceof ApiError
      ? (reasons[error.code] ?? error.message)
      : error instanceof Error
        ? error.message
        : String(error);
  return (
    <p role="alert" className="error-notice">
      {message}
    </p>
  );
}

export function Section({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="detail-section">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

export function shortAddress(value: string) {
  return value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value;
}

export function formatRegistryStatus(account?: {
  status: number;
  blocked?: boolean;
}) {
  if (!account) return "—";
  const status =
    ["未登録", "有効", "停止", undefined, "失効"][account.status] ?? "不明";
  return account.blocked ? `${status}（遮断中）` : status;
}

export function formatRegistryExpiry(account?: {
  status: number;
  validUntil: string;
}) {
  if (!account || account.status === 0) return "—";
  if (account.validUntil === "0") return "無期限";
  const date = new Date(Number(account.validUntil) * 1_000);
  return Number.isNaN(date.getTime())
    ? `${account.validUntil}（UNIX 秒）`
    : `${date.toLocaleString("ja-JP", { timeZone: "UTC" })} UTC`;
}

export function displayAmount(value?: string) {
  if (value === undefined) return "—";
  const amount = BigInt(value);
  const fraction = String(amount % 1_000_000n)
    .padStart(6, "0")
    .replace(/0+$/, "");
  return `${new Intl.NumberFormat("ja-JP").format(amount / 1_000_000n)}${fraction ? `.${fraction}` : ""}`;
}

export function baseAmount(value: string) {
  if (!/^\d{1,24}(?:\.\d{1,6})?$/.test(value))
    throw new Error("金額は小数第 6 位まで入力してください。");
  const [whole, fraction = ""] = value.split(".");
  const amount = BigInt(whole + fraction.padEnd(6, "0"));
  if (amount === 0n) throw new Error("金額は 0 より大きくしてください。");
  return amount.toString();
}

export function jsonPost(value?: object, headers?: HeadersInit): RequestInit {
  const merged = new Headers(headers);
  if (value) merged.set("Content-Type", "application/json");
  return {
    method: "POST",
    headers: merged,
    body: value ? JSON.stringify(value) : undefined,
  };
}

export function formData(event: React.FormEvent<HTMLFormElement>) {
  event.preventDefault();
  return new FormData(event.currentTarget);
}

export function reason(code: string | null | undefined) {
  return code ? (reasons[code] ?? code) : null;
}
