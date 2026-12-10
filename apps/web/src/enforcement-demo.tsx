"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ApiError, api } from "./api";
import { browserKey } from "./browser";
import { DemoTestTransaction } from "./demo-test-transaction";
import { DemoWalletAction } from "./demo-wallet-action";
import {
  baseAmount,
  ErrorNotice,
  formData,
  jsonPost,
  Section,
  Status,
  shortAddress,
} from "./ui";
import {
  WalletBalances,
  type WalletToken,
  walletTokens,
} from "./wallet-balances";

type Action = "token-transfer" | "eth-transfer" | "deploy";
type AccountState = {
  address: string;
  registryStatus: number;
  enforcementEnabled: boolean;
  balances: Record<WalletToken, string>;
  l1BalanceWei: string;
  l2BalanceWei: string;
  probeCount: string;
  maxFeePerGasWei: string;
  minFeePerGasWei: string;
  requiredWei: Record<Action, string>;
};
type Deposit = {
  l1TxHash: string;
  l1Status: string;
  l2TxHash: string | null;
  l2Status: string;
  l2BalanceWei: string;
  probeCountBefore: string;
  probeCountAfter: string;
};
type Submission = {
  accepted: boolean;
  txHash: string;
  error?: { code: number; message: string };
};
type SendInput = {
  route: "direct" | "gateway";
  action: Action;
  label: string;
  form?: { address: string; token: WalletToken; amount: string };
};
type Attempt = SendInput & { id: string; result: Submission };
const resultLabels: Record<string, string> = {
  pending: "待機中",
  success: "成功",
  confirmed: "確認済み",
  failed: "失敗",
};
const accountStatuses = [
  "unregistered",
  "approved",
  "suspended",
  "blocked",
  "revoked",
];
const prefix = "/v1/attacker";
const storageKey = "ledgera:last-enforcement-deposit";
const transferFormId = "external-transfer-form";

function ether(text: string) {
  const unit = 10n ** 18n;
  const amount = BigInt(text);
  const tail = (amount % unit).toString().padStart(18, "0").replace(/0+$/, "");
  return [String(amount / unit), tail].filter(Boolean).join(".");
}

function submissionMessage(result: Submission) {
  if (result.accepted) return "ネットワークに送信しました。";
  return result.error?.message.includes("ledgera: sender not allowed")
    ? "このアドレスは未登録のため、取引できません。"
    : "ネットワークが取引を受け付けませんでした。";
}

export function ExternalWallet({
  enabled,
  address,
  demo,
}: {
  enabled: boolean;
  address?: string;
  demo: boolean;
}) {
  const cache = useQueryClient();
  const [history, setHistory] = useState<Attempt[]>([]);
  const [hash, setHash] = useState<string>();
  const key = useRef<string>(undefined);
  const refresh = () =>
    cache.invalidateQueries({ queryKey: ["demo", "enforcement"] });
  const state = useQuery({
    queryKey: ["demo", "enforcement"],
    queryFn: () => api<AccountState>("demo", `${prefix}/status`),
    refetchInterval: 2_000,
    enabled,
  });
  const deposit = useMutation({
    mutationFn: () => {
      key.current ??= sessionStorage.getItem(storageKey) ?? browserKey();
      sessionStorage.setItem(storageKey, key.current);
      return api<Deposit>(
        "demo",
        `${prefix}/l1-deposit`,
        jsonPost(
          { mintEth: "0.001", action: "probe" },
          { "Idempotency-Key": key.current },
        ),
      );
    },
    onSuccess: (view) => setHash(view.l1TxHash),
  });
  const pending = useQuery({
    queryKey: ["demo", "enforcement-deposit", hash],
    queryFn: () => api<Deposit>("demo", `${prefix}/deposits/${hash}`),
    enabled: enabled && Boolean(hash),
    initialData: deposit.data,
    refetchInterval: (query) =>
      query.state.data?.l1Status === "failed" ||
      (query.state.data?.l2Status && query.state.data.l2Status !== "pending")
        ? false
        : 2_000,
  });
  const submit = useMutation({
    mutationFn: (input: SendInput) =>
      api<Submission>(
        "demo",
        `${prefix}/l2-send`,
        jsonPost({
          route: input.route,
          action: input.action,
          ...(input.form && {
            toAddress: input.form.address,
            token: input.form.token,
            amount: baseAmount(input.form.amount),
          }),
        }),
      ),
    onSuccess: (result, input) => {
      setHistory((old) =>
        [{ ...input, id: browserKey(), result }, ...old].slice(0, 20),
      );
      return refresh();
    },
  });
  const target = state.data;
  const current = pending.data;
  const transfers = history.filter((row) => row.action === "token-transfer");
  const ready = Boolean(
    target?.enforcementEnabled && target.registryStatus === 0,
  );
  const canSend = (action: Action) =>
    Boolean(
      ready &&
        target &&
        BigInt(target.maxFeePerGasWei) >= BigInt(target.minFeePerGasWei) &&
        BigInt(target.l2BalanceWei) >= BigInt(target.requiredWei[action]),
    );
  const depositRunning = Boolean(
    current && current.l1Status !== "failed" && current.l2Status === "pending",
  );
  const sendError =
    submit.error instanceof ApiError
      ? submit.error.code === "ATTACKER_NOT_READY"
        ? new Error(
            "手数料用の ETH 残高とネットワーク手数料を確認してください。",
          )
        : submit.error.code === "INVALID_REQUEST"
          ? new Error("宛先アドレスと金額を確認してください。")
          : submit.error
      : submit.error;

  return (
    <section className="role-picker">
      <p className="section-label">外部ウォレット</p>
      <h1>ウォレット</h1>
      <div className="account-bar">
        <div>
          <strong>外部ユーザー</strong>
          <Status
            value={
              target
                ? (accountStatuses[target.registryStatus] ?? "要確認")
                : !enabled
                  ? "登録状態は未取得"
                  : state.isError
                    ? "登録状態の取得に失敗"
                    : "状態を確認中"
            }
          />
        </div>
      </div>
      {target?.registryStatus === 0 && (
        <p className="notice">
          VASP に登録されていないため、このネットワークでは送金を拒否されます。
        </p>
      )}
      {!enabled && (
        <p className="notice">この環境では登録状態と残高を照会できません。</p>
      )}
      <WalletBalances
        address={target?.address ?? address}
        balances={target?.balances}
        error={state.error}
      >
        <p className="small-note">
          手数料用残高 {target ? `${ether(target.l2BalanceWei)} ETH` : "—"}
        </p>
      </WalletBalances>
      <Section title="送金">
        <form
          id={transferFormId}
          className="form-grid"
          onSubmit={(event) => {
            const submitter = (event.nativeEvent as SubmitEvent)
              .submitter as HTMLButtonElement | null;
            const form = formData(event);
            submit.mutate({
              route: submitter?.value === "gateway" ? "gateway" : "direct",
              action: "token-transfer",
              label:
                submitter?.value === "gateway"
                  ? "Gateway 経由で送金"
                  : "ウォレットから送金",
              form: {
                address: String(form.get("address")),
                token: String(form.get("token")) as WalletToken,
                amount: String(form.get("amount")),
              },
            });
          }}
        >
          <label className="full">
            宛先アドレス
            <input name="address" placeholder="0x…" required />
          </label>
          <label>
            トークン
            <select name="token">
              {walletTokens.map((token) => (
                <option key={token}>{token}</option>
              ))}
            </select>
          </label>
          <label>
            金額
            <input name="amount" inputMode="decimal" required />
          </label>
          <div className="full button-row">
            <button
              type="submit"
              disabled={!canSend("token-transfer") || submit.isPending}
            >
              送る
            </button>
            <span className="small-note">
              手数料{" "}
              {target
                ? `最大 ${ether(target.requiredWei["token-transfer"])} ETH`
                : "確認中"}
            </span>
          </div>
        </form>
        {enabled && target && !canSend("token-transfer") && (
          <p className="small-note">
            送金に必要な手数料用 ETH
            またはネットワークの状態を確認してください。
          </p>
        )}
        <ErrorNotice error={sendError} />
        {submit.data && (
          <div className="operation" aria-live="polite">
            <Status value={submit.data.accepted ? "submitted" : "failed"} />
            <span>{submissionMessage(submit.data)}</span>
          </div>
        )}
      </Section>
      {demo && <DemoTestTransaction service="demo" />}
      <Section title="交換">
        <div className="form-grid">
          <label>
            売るトークン
            <select disabled>
              <option>tJPY</option>
            </select>
          </label>
          <label>
            買う金額（tUSD）
            <input inputMode="decimal" disabled />
          </label>
          <div className="full button-row">
            <button type="button" disabled>
              見積もりを取得
            </button>
          </div>
        </div>
        <p className="small-note">
          VASP の口座がないため、交換の見積もりを取得できません。
        </p>
      </Section>
      <Section title="履歴">
        {!transfers.length && <p className="notice">取引はまだありません。</p>}
        <ul className="history">
          {transfers.map((row) => (
            <li key={row.id}>
              <span>
                送金 {row.form?.amount ?? "1"} {row.form?.token ?? "tUSD"}
              </span>
              <Status value={row.result.accepted ? "submitted" : "failed"} />
              <span>{submissionMessage(row.result)}</span>
              {row.form && (
                <code title={row.form.address}>
                  宛先 {shortAddress(row.form.address)}
                </code>
              )}
            </li>
          ))}
        </ul>
      </Section>
      <DemoWalletAction target="demo-external-actions">
        <div className="external-demo-tools">
          <p className="demo-caption">
            Gateway 経由の送金は、左側の宛先・トークン・金額を使います。
          </p>
          <div className="button-row">
            <button
              type="submit"
              form={transferFormId}
              value="gateway"
              className="secondary"
              disabled={!canSend("token-transfer") || submit.isPending}
            >
              Gateway 経由で送金
            </button>
            {(
              [
                ["eth-transfer", "L2 に直接 ETH 送金"],
                ["deploy", "L2 に直接コントラクト配備"],
              ] as const
            ).map(([action, label]) => (
              <button
                key={action}
                type="button"
                className="secondary"
                disabled={!canSend(action) || submit.isPending}
                onClick={() =>
                  submit.mutate({ route: "direct", action, label })
                }
              >
                {label}
              </button>
            ))}
            <button
              type="button"
              disabled={!ready || deposit.isPending || depositRunning}
              onClick={() => {
                if (
                  current?.l2Status === "success" ||
                  current?.l2Status === "failed" ||
                  current?.l1Status === "failed"
                ) {
                  sessionStorage.removeItem(storageKey);
                  key.current = undefined;
                }
                deposit.mutate();
              }}
            >
              L1 Deposit でカウンタを呼ぶ
            </button>
          </div>
          <ErrorNotice error={deposit.error ?? pending.error} />
          <details>
            <summary>ネットワーク・検証用の情報</summary>
            {target && (
              <dl className="network-list">
                <div>
                  <dt>アドレス</dt>
                  <dd>
                    <code className="enforcement-address">
                      {target.address}
                    </code>
                  </dd>
                </div>
                <div>
                  <dt>Sepolia 残高</dt>
                  <dd>{ether(target.l1BalanceWei)} ETH</dd>
                </div>
                <div>
                  <dt>L2 残高</dt>
                  <dd>{ether(target.l2BalanceWei)} ETH</dd>
                </div>
                <div>
                  <dt>DepositProbe</dt>
                  <dd>{target.probeCount}</dd>
                </div>
                <div>
                  <dt>L2 手数料上限</dt>
                  <dd>{target.maxFeePerGasWei} wei / gas</dd>
                </div>
              </dl>
            )}
          </details>
          {current && (
            <details open>
              <summary>L1 Deposit の結果</summary>
              <div className="enforcement-output">
                <p>
                  L1 {resultLabels[current.l1Status]}{" "}
                  <code>{current.l1TxHash}</code>
                </p>
                <p>
                  L2 {resultLabels[current.l2Status]}{" "}
                  {current.l2TxHash && <code>{current.l2TxHash}</code>}
                </p>
                <p>
                  カウンタ {current.probeCountBefore} →{" "}
                  {current.probeCountAfter}
                </p>
                <p>L2 残高 {ether(current.l2BalanceWei)} ETH</p>
              </div>
            </details>
          )}
          {!!history.length && (
            <details>
              <summary>送信結果の詳細</summary>
              <p className="demo-caption">
                受付前に拒否された取引は、チェーンの取引一覧には表示されません。
              </p>
              <ul className="record-list">
                {history.map(({ id, label, result }) => (
                  <li className="enforcement-output" key={id}>
                    <strong>{label}</strong>
                    <p>
                      <code>{result.txHash}</code>
                    </p>
                    {result.accepted && <p>受付済み</p>}
                    {result.error && <p>{result.error.message}</p>}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      </DemoWalletAction>
    </section>
  );
}
