"use client";

import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import Link from "next/link";
import { useRef, useState } from "react";
import { ApiError, api } from "./api";
import { browserKey } from "./browser";
import { DemoTreasury, treasuryQueryKey } from "./demo-treasury";
import { SwapAdmin } from "./swap-history";
import { TransferHistory } from "./transfer-history";
import {
  baseAmount,
  displayAmount,
  ErrorNotice,
  formatRegistryExpiry,
  formData,
  jsonPost,
  Section,
  Status,
  shortAddress,
} from "./ui";
import { type WalletToken, walletTokens } from "./wallet-balances";

type Customer = {
  id: string;
  familyName: string;
  givenName: string;
  kycStatus: string;
  suspended: boolean;
  suspensionPending: boolean;
  address: string | null;
};
type Approval = { memberId: number; txHash: string; blockNumber: string };
type Proposal = {
  id: string;
  type: string;
  params: Record<string, unknown>;
  reason: string;
  status: string;
  to: string;
  data: string;
  safeTxHash: string;
  safeNonce: string;
  approvals: Approval[];
  threshold: number;
  requestedBy: { vaspId?: number; memberId?: number };
  withdrawalRequest: { requestedAt: string; reason: string } | null;
  cancellation: { approvals: Approval[]; executedTxHash: string | null } | null;
};
type Alert = {
  id: string;
  customerId: string;
  transferId: string;
  address: string;
  rule: string;
  status: string;
  detail: { token: string; amount: string };
  proposalId: string | null;
  blockNumber: string;
};
type TravelParty = {
  address: string;
  naturalPerson: {
    name: { primaryIdentifier: string; secondaryIdentifier: string };
  };
};
type Travel = {
  refId: string;
  requestId: string | null;
  status: string;
  counterpartyVaspId: number;
  nameMatch: boolean | null;
  txHash: string | null;
  tokenSymbol?: WalletToken;
  createdAt: string;
  decidedAt: string | null;
  message: {
    token: string;
    amount: string;
    expiry: number;
    originatorVaspId: number;
    beneficiaryVaspId: number;
    originator: TravelParty;
    beneficiary: TravelParty;
  };
};
type Disclosure = {
  id: string;
  address: string;
  requestedBy: string;
  reason: string;
  status: string;
};
type RegistryStatus = {
  indexedBlock: string;
  finalizedBlock: string | null;
  registryVersion: string;
  enforcementEnabled: boolean;
};
const statusNames = ["未登録", "有効", "停止", "遮断", "失効"];
const registryAccountStatus = { active: 1, suspended: 2 } as const;
const adminTabs = [
  ["customers", "顧客"],
  ["transfers", "送金履歴"],
  ["swaps", "両替"],
  ["received", "トラベルルール（受信）"],
  ["sent", "トラベルルール（送信）"],
  ["alerts", "アラート"],
  ["disclosures", "開示請求"],
] as const;
type AdminTab = (typeof adminTabs)[number][0];

function useAction(service: string) {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (input: { path: string; payload?: object }) =>
      api(
        service,
        input.path,
        jsonPost(
          /\/(kyc\/approve|suspend|reinstate)$/.test(input.path)
            ? { requestId: browserKey(), ...input.payload }
            : input.payload,
        ),
      ),
    onSuccess: () =>
      Promise.all([
        cache.invalidateQueries({ queryKey: [service] }),
        cache.invalidateQueries({ queryKey: ["indexer"] }),
      ]),
  });
}

export function safetyAt(block: string, chain?: RegistryStatus) {
  if (chain?.finalizedBlock && BigInt(block) <= BigInt(chain.finalizedBlock))
    return "finalized";
  return "pending";
}

function Customers({ bank, demo }: { bank: "a" | "b"; demo: boolean }) {
  const service = `vasp-${bank}`;
  const cache = useQueryClient();
  const list = useQuery({
    queryKey: [service, "customers"],
    queryFn: () =>
      api<{ customers: Customer[] }>(service, "/v1/admin/customers"),
    refetchInterval: 2_000,
  });
  const [page, setPage] = useState(0);
  const [recipient, setRecipient] = useState<Customer>();
  const action = useAction(service);
  const depositIntent = useRef<{ details: string; key: string }>(undefined);
  const deposit = useMutation({
    mutationFn: (input: {
      token: string;
      to: string;
      amount: string;
      key: string;
    }) =>
      api<{ txHash: string }>(
        "demo",
        `/v1/treasury/${bank}/deposit`,
        jsonPost({
          token: input.token,
          to: input.to,
          amount: baseAmount(input.amount),
          requestId: input.key,
        }),
      ),
    onSuccess: () => {
      depositIntent.current = undefined;
      return cache.invalidateQueries({ queryKey: treasuryQueryKey(bank) });
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 422)
        depositIntent.current = undefined;
    },
  });
  const displayed = list.data?.customers.slice(page * 12, page * 12 + 12) ?? [];
  const registry = useQueries({
    queries: displayed.map(({ address }) => ({
      queryKey: ["indexer", "registry", address],
      queryFn: () =>
        api<{ account: { status: number; validUntil: string } }>(
          "indexer",
          `/v1/registry/accounts/${address}`,
        ),
      enabled: Boolean(address),
      refetchInterval: 2_000,
    })),
  });
  return (
    <Section title="顧客">
      {displayed.length === 0 && (
        <p className="notice">
          {list.isPending ? "取得中" : "顧客がいません。"}
        </p>
      )}
      <ul className="record-list">
        {displayed.map((customer, index) => {
          const path = `/v1/admin/customers/${customer.id}`;
          const account = registry[index].data?.account;
          const chain = account?.status;
          return (
            <li key={customer.id}>
              <div className="record-title">
                <strong>
                  {customer.familyName} {customer.givenName}
                </strong>
                <code>{customer.id}</code>
              </div>
              <div className="button-row">
                <Status value={customer.kycStatus} />
                {customer.suspensionPending && (
                  <span>停止処理中（出金停止済み）</span>
                )}
                {customer.suspended &&
                  !customer.suspensionPending &&
                  chain === registryAccountStatus.active && (
                    <span>VASP 内で出金停止中</span>
                  )}
                {customer.address && (
                  <code title={customer.address}>
                    {shortAddress(customer.address)}
                  </code>
                )}
                {customer.address && (
                  <>
                    <span>
                      Registry {chain === undefined ? "—" : statusNames[chain]}
                    </span>
                    <span>登録の有効期限 {formatRegistryExpiry(account)}</span>
                  </>
                )}
              </div>
              <div className="button-row">
                {["pending", "error"].includes(customer.kycStatus) && (
                  <>
                    <button
                      type="button"
                      disabled={action.isPending}
                      onClick={() =>
                        action.mutate({ path: `${path}/kyc/approve` })
                      }
                    >
                      承認
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={action.isPending}
                      onClick={() =>
                        action.mutate({ path: `${path}/kyc/reject` })
                      }
                    >
                      却下
                    </button>
                  </>
                )}
                {customer.kycStatus === "approved" && (
                  <>
                    {!customer.suspensionPending &&
                      chain === registryAccountStatus.active && (
                        <button
                          type="button"
                          className="secondary"
                          disabled={action.isPending}
                          onClick={() =>
                            action.mutate({ path: `${path}/suspend` })
                          }
                        >
                          停止
                        </button>
                      )}
                    {!customer.suspensionPending &&
                      (chain === registryAccountStatus.suspended ||
                        (chain === registryAccountStatus.active &&
                          customer.suspended)) && (
                        <button
                          type="button"
                          className="secondary"
                          disabled={action.isPending}
                          onClick={() =>
                            action.mutate({ path: `${path}/reinstate` })
                          }
                        >
                          停止を解除
                        </button>
                      )}
                    {demo && customer.address && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          deposit.reset();
                          setRecipient(customer);
                        }}
                      >
                        入金（デモ）
                      </button>
                    )}
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {(list.data?.customers.length ?? 0) > 12 && (
        <div className="button-row">
          <button
            type="button"
            className="secondary"
            disabled={page === 0}
            onClick={() => setPage(page - 1)}
          >
            前へ
          </button>
          <button
            type="button"
            className="secondary"
            disabled={(page + 1) * 12 >= (list.data?.customers.length ?? 0)}
            onClick={() => setPage(page + 1)}
          >
            次へ
          </button>
        </div>
      )}
      {recipient?.address && (
        <form
          className="form-grid"
          onSubmit={(event) => {
            const data = formData(event);
            const to = recipient.address;
            if (!to || deposit.isPending) return;
            const token = String(data.get("token"));
            const amount = String(data.get("amount"));
            const details = JSON.stringify([to, token, amount]);
            if (depositIntent.current?.details !== details) {
              depositIntent.current = { details, key: browserKey() };
            }
            deposit.mutate({
              token,
              amount,
              to,
              key: depositIntent.current.key,
            });
          }}
        >
          <p className="full">
            入金先 {recipient.familyName} {recipient.givenName}
          </p>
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
          <div className="button-row full">
            <button type="submit" disabled={deposit.isPending}>
              入金する
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => setRecipient(undefined)}
            >
              閉じる
            </button>
          </div>
          {deposit.data && (
            <p className="full" role="status">
              入金完了 <code>{shortAddress(deposit.data.txHash)}</code>
            </p>
          )}
          <ErrorNotice error={deposit.error} />
        </form>
      )}
      <ErrorNotice error={list.error ?? action.error} />
    </Section>
  );
}

function TravelPartySummary({
  label,
  party,
  vaspId,
}: {
  label: string;
  party: TravelParty;
  vaspId: number;
}) {
  const { primaryIdentifier, secondaryIdentifier } = party.naturalPerson.name;
  return (
    <div>
      <strong>{label}</strong>
      <p>
        VASP {vaspId} · {primaryIdentifier} {secondaryIdentifier}
      </p>
      <code>{party.address}</code>
    </div>
  );
}

function TravelBalance({ label, address }: { label: string; address: string }) {
  const data = useQuery({
    queryKey: ["indexer", "travel-rule-balance", address],
    queryFn: () =>
      api<{ blockNumber: string; balances: Record<WalletToken, string> }>(
        "indexer",
        `/v1/accounts/${address}/balances`,
      ),
    refetchInterval: 5_000,
  });
  const snapshot = data.data;
  return (
    <div>
      <strong>{label}</strong>
      {snapshot && (
        <>
          <p>
            {walletTokens
              .map(
                (token) =>
                  `${displayAmount(snapshot.balances[token])} ${token}`,
              )
              .join(" · ")}
          </p>
          <p className="small-note">ブロック {snapshot.blockNumber}</p>
        </>
      )}
      {data.isPending && <p className="small-note">残高を取得中…</p>}
      <ErrorNotice error={data.error} />
    </div>
  );
}

function TravelDetails({ row }: { row: Travel }) {
  const [open, setOpen] = useState(false);
  const { message } = row;
  return (
    <details
      className="travel-details"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>残高・取引の詳細</summary>
      {open && (
        <>
          <p className="small-note">インデクサーが取得した最新の残高</p>
          <div className="travel-parties">
            <TravelBalance
              label="送信元の残高"
              address={message.originator.address}
            />
            <TravelBalance
              label="受取先の残高"
              address={message.beneficiary.address}
            />
          </div>
        </>
      )}
      <dl className="travel-metadata">
        <dt>トークンのアドレス</dt>
        <dd>
          <code>{message.token}</code>
        </dd>
        <dt>記録日時</dt>
        <dd>{new Date(row.createdAt).toLocaleString("ja-JP")}</dd>
        <dt>有効期限</dt>
        <dd>{new Date(message.expiry * 1_000).toLocaleString("ja-JP")}</dd>
        {row.decidedAt && (
          <>
            <dt>判定日時</dt>
            <dd>{new Date(row.decidedAt).toLocaleString("ja-JP")}</dd>
          </>
        )}
        <dt>チェーン上の取引</dt>
        <dd>
          {row.txHash ? (
            <Link href={`/explorer?q=${row.txHash}`}>
              <code>{row.txHash}</code>
            </Link>
          ) : (
            "—"
          )}
        </dd>
      </dl>
    </details>
  );
}

function TravelRules({
  service,
  direction,
}: {
  service: string;
  direction: "in" | "out";
}) {
  const data = useQuery({
    queryKey: [service, "travel-rule", direction],
    queryFn: () =>
      api<{ messages: Travel[] }>(
        service,
        `/v1/admin/travel-rule?direction=${direction}`,
      ),
    refetchInterval: 2_000,
  });
  const action = useAction(service);
  return (
    <Section
      title={
        direction === "in" ? "受信したトラベルルール" : "送信したトラベルルール"
      }
    >
      {data.isPending && <p className="notice">トラベルルールを取得中…</p>}
      {data.data?.messages.length === 0 && (
        <p className="notice">申請がありません。</p>
      )}
      <ul className="record-list">
        {data.data?.messages.map((row) => {
          const { message } = row;
          return (
            <li key={row.refId}>
              <div className="record-title">
                <strong>VASP {row.counterpartyVaspId}</strong>
                <Status value={row.status} />
              </div>
              <p className="small-note">
                送金リクエスト ID <code>{row.requestId ?? "未通知"}</code>
              </p>
              <p className="small-note">
                参照 ID <code>{row.refId}</code>
              </p>
              <div className="button-row">
                <span>
                  送金額 {displayAmount(message.amount)} {row.tokenSymbol}
                </span>
                {row.nameMatch !== null && (
                  <span>氏名照合 {row.nameMatch ? "一致" : "不一致"}</span>
                )}
              </div>
              <div className="travel-parties">
                <TravelPartySummary
                  label="送信元"
                  party={message.originator}
                  vaspId={message.originatorVaspId}
                />
                <TravelPartySummary
                  label="受取先"
                  party={message.beneficiary}
                  vaspId={message.beneficiaryVaspId}
                />
              </div>
              <TravelDetails row={row} />
              {direction === "in" && row.status === "pending" && (
                <div className="button-row">
                  <button
                    type="button"
                    disabled={action.isPending}
                    onClick={() =>
                      action.mutate({
                        path: `/v1/admin/travel-rule/${row.refId}/approve`,
                      })
                    }
                  >
                    承認
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={action.isPending}
                    onClick={() =>
                      action.mutate({
                        path: `/v1/admin/travel-rule/${row.refId}/reject`,
                      })
                    }
                  >
                    却下
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <ErrorNotice error={data.error ?? action.error} />
    </Section>
  );
}

function Alerts({ service }: { service: string }) {
  const data = useQuery({
    queryKey: [service, "alerts"],
    queryFn: () => api<{ alerts: Alert[] }>(service, "/v1/admin/alerts"),
    refetchInterval: 2_000,
  });
  const proposals = useQuery({
    queryKey: ["consortium", "proposals"],
    queryFn: () =>
      api<{ proposals: Proposal[] }>("consortium", "/v1/proposals"),
    enabled: Boolean(data.data?.alerts.some((row) => row.proposalId)),
    refetchInterval: 2_000,
  });
  const chain = useQuery({
    queryKey: ["indexer", "status"],
    queryFn: () => api<RegistryStatus>("indexer", "/v1/status"),
    refetchInterval: 2_000,
  });
  const action = useAction(service);
  return (
    <Section title="アラート">
      {!data.data?.alerts.length && (
        <p className="notice">アラートがありません。</p>
      )}
      <ul className="record-list">
        {data.data?.alerts.map((row) => {
          const proposal = proposals.data?.proposals.find(
            (item) => item.id === row.proposalId,
          );
          return (
            <li key={row.id}>
              <div className="record-title">
                <strong>
                  {row.rule === "LARGE_AMOUNT" ? "大口入金" : "氏名の一致"}
                </strong>
                <Status value={row.status} />
              </div>
              <p>
                {row.customerId} · {displayAmount(row.detail.amount)}{" "}
                {row.detail.token}
              </p>
              <p>
                根拠の入金{" "}
                <code title={row.transferId}>
                  {shortAddress(row.transferId)}
                </code>{" "}
                <span>{safetyAt(row.blockNumber, chain.data)}</span>
              </p>
              {proposal && (
                <p>
                  凍結の承認 {proposal.approvals.length} / {proposal.threshold}
                </p>
              )}
              {row.status === "open" && (
                <div className="button-row">
                  <button
                    type="button"
                    disabled={action.isPending}
                    onClick={() =>
                      action.mutate({
                        path: `/v1/admin/alerts/${row.id}/request-freeze`,
                      })
                    }
                  >
                    凍結を申請
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={action.isPending}
                    onClick={() =>
                      action.mutate({
                        path: `/v1/admin/alerts/${row.id}/close`,
                      })
                    }
                  >
                    閉じる
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <ErrorNotice error={data.error ?? action.error} />
    </Section>
  );
}

function Disclosures({ service }: { service: string }) {
  const list = useQuery({
    queryKey: [service, "disclosures"],
    queryFn: () =>
      api<{ requests: Disclosure[] }>(service, "/v1/admin/disclosure-requests"),
    refetchInterval: 2_000,
  });
  const action = useAction(service);
  return (
    <Section title="開示請求">
      {!list.data?.requests.length && (
        <p className="notice">開示請求がありません。</p>
      )}
      <ul className="record-list">
        {list.data?.requests.map((row) => (
          <li key={row.id}>
            <div className="record-title">
              <code title={row.address}>{shortAddress(row.address)}</code>
              <Status value={row.status} />
            </div>
            <p>
              請求者{" "}
              {row.requestedBy === "auditor" ? "監査者" : row.requestedBy}
            </p>
            <p>{row.reason}</p>
            {row.status === "pending" && (
              <div className="button-row">
                <button
                  type="button"
                  disabled={action.isPending}
                  onClick={() =>
                    action.mutate({
                      path: `/v1/admin/disclosure-requests/${row.id}/approve`,
                    })
                  }
                >
                  承認
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={action.isPending}
                  onClick={() =>
                    action.mutate({
                      path: `/v1/admin/disclosure-requests/${row.id}/reject`,
                    })
                  }
                >
                  却下
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      <ErrorNotice error={list.error ?? action.error} />
    </Section>
  );
}

export function VaspAdmin({ bank, demo }: { bank: "a" | "b"; demo: boolean }) {
  const [tab, setTab] = useState<AdminTab>("customers");
  const service = `vasp-${bank}`;
  return (
    <section className="role-picker">
      <h1>VASP {bank.toUpperCase()}</h1>
      <fieldset className="button-row section-selector">
        <legend className="visually-hidden">VASP の表示</legend>
        {adminTabs.map(([key, text]) => (
          <button
            type="button"
            key={key}
            className="secondary"
            aria-pressed={tab === key}
            onClick={() => setTab(key)}
          >
            {text}
          </button>
        ))}
      </fieldset>
      {tab === "customers" && (
        <>
          {demo && <DemoTreasury bank={bank} />}
          <Customers bank={bank} demo={demo} />
        </>
      )}
      {tab === "transfers" && <TransferHistory service={service} />}
      {tab === "swaps" && <SwapAdmin service={service} />}
      {tab === "received" && <TravelRules service={service} direction="in" />}
      {tab === "sent" && <TravelRules service={service} direction="out" />}
      {tab === "alerts" && <Alerts service={service} />}
      {tab === "disclosures" && <Disclosures service={service} />}
    </section>
  );
}

export function Consortium() {
  const [member, setMember] = useState(1);
  const listed = useQuery({
    queryKey: ["consortium", "proposals"],
    queryFn: () =>
      api<{ proposals: Proposal[] }>("consortium", "/v1/proposals"),
    refetchInterval: 2_000,
  });
  const registry = useQuery({
    queryKey: ["indexer", "vasps"],
    queryFn: () =>
      api<{ vasps: Array<{ vaspId: number; name: string; status: number }> }>(
        "indexer",
        "/v1/registry/vasps",
      ),
    refetchInterval: 2_000,
  });
  const state = useQuery({
    queryKey: ["indexer", "status"],
    queryFn: () => api<RegistryStatus>("indexer", "/v1/status"),
    refetchInterval: 2_000,
  });
  const action = useAction("consortium");
  return (
    <section className="role-picker">
      <h1>コンソーシアム</h1>
      <label className="member-control">
        操作する構成員
        <select
          value={member}
          onChange={(event) => setMember(Number(event.target.value))}
        >
          {[1, 2, 3].map((id) => (
            <option key={id} value={id}>
              構成員 {id}
            </option>
          ))}
        </select>
      </label>
      <Section title="申請">
        {!listed.data?.proposals.length && (
          <p className="notice">申請がありません。</p>
        )}
        <ul className="record-list">
          {listed.data?.proposals.map((row) => {
            const active = [
              "open",
              "executable",
              "failed",
              "cancelling",
            ].includes(row.status);
            const canExecute =
              ["executable", "failed"].includes(row.status) &&
              !row.withdrawalRequest;
            const send = (operation: string) =>
              action.mutate({
                path: `/v1/proposals/${row.id}/${operation}`,
                payload: { memberId: member },
              });
            return (
              <li key={row.id}>
                <div className="record-title">
                  <strong>
                    {row.type === "BLOCK_ACCOUNT" ? "アドレス凍結" : row.type}
                  </strong>
                  <Status value={row.status} />
                </div>
                <p>
                  申請者{" "}
                  {row.requestedBy.vaspId !== undefined
                    ? `VASP ${row.requestedBy.vaspId}`
                    : `構成員 ${row.requestedBy.memberId}`}{" "}
                  · 承認 {row.approvals.length} / {row.threshold}
                </p>
                <p>{row.reason}</p>
                {row.withdrawalRequest && (
                  <p className="error-notice">
                    取り下げ依頼 {row.withdrawalRequest.reason}
                  </p>
                )}
                {row.status === "cancelling" && (
                  <p>
                    取り下げの承認 {row.cancellation?.approvals.length ?? 0} /{" "}
                    {row.threshold}
                  </p>
                )}
                <details>
                  <summary>申請と承認の詳細</summary>
                  <dl className="detail-pairs">
                    <dt>対象</dt>
                    <dd>
                      <code title={row.to}>{shortAddress(row.to)}</code>
                    </dd>
                    <dt>Safe 取引</dt>
                    <dd>
                      <code title={row.safeTxHash}>
                        {shortAddress(row.safeTxHash)}
                      </code>
                    </dd>
                  </dl>
                  <pre>{JSON.stringify(row.params, null, 2)}</pre>
                  <ul>
                    {row.approvals.map((approval) => (
                      <li key={approval.memberId}>
                        構成員 {approval.memberId} · ブロック{" "}
                        {approval.blockNumber} ·{" "}
                        <code title={approval.txHash}>
                          {shortAddress(approval.txHash)}
                        </code>
                      </li>
                    ))}
                  </ul>
                </details>
                {active && (
                  <div className="button-row">
                    <button
                      type="button"
                      disabled={
                        action.isPending ||
                        row.status === "cancelling" ||
                        row.approvals.some((item) => item.memberId === member)
                      }
                      onClick={() => send("approve")}
                    >
                      承認
                    </button>
                    <button
                      type="button"
                      disabled={action.isPending || !canExecute}
                      onClick={() => send("execute")}
                    >
                      {row.status === "failed" ? "再実行" : "実行"}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={action.isPending}
                      onClick={() => send("cancel")}
                    >
                      取り下げ
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        <ErrorNotice error={listed.error ?? action.error} />
      </Section>
      <Section title="Registry">
        <p>
          規則{" "}
          {state.data ? (state.data.enforcementEnabled ? "有効" : "無効") : "—"}{" "}
          · バージョン {state.data?.registryVersion ?? "—"}
        </p>
        <ul className="record-list">
          {registry.data?.vasps.map((row) => (
            <li key={row.vaspId}>
              VASP {row.vaspId}　{row.name} ·{" "}
              {row.status === 1 ? "有効" : "停止"}
            </li>
          ))}
        </ul>
        <ErrorNotice error={registry.error ?? state.error} />
      </Section>
    </section>
  );
}
