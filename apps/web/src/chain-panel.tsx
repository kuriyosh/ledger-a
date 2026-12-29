"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "./api";
import { transactionOperation } from "./transaction-operation";
import {
  type ChainTransaction,
  type SequencerReceipt,
  TransactionDetail,
  transactionAmount,
  transactionParticipants,
} from "./transactions";
import {
  ErrorNotice,
  formatRegistryExpiry,
  formatRegistryStatus,
  jsonPost,
  Status,
  shortAddress,
} from "./ui";

type ChainStatus = {
  indexedBlock: string;
  unsafeBlock: string | null;
  safeBlock: string | null;
  finalizedBlock: string | null;
  enforcementEnabled: boolean;
  registryVersion: string;
};
type Registry = {
  address: string;
  vaspId: number;
  kind: number;
  status: number;
  blocked?: boolean;
  validUntil: string;
};
const tabs = [
  ["transactions", "取引"],
  ["registry", "登録簿"],
  ["network", "ネットワーク"],
] as const;
type Tab = (typeof tabs)[number][0];
const registryKind = ["未登録", "顧客", "自己勘定", "リレイヤー", "運営"];
const number = new Intl.NumberFormat("ja-JP");
const show = (value?: string | null) =>
  value && !value.startsWith("-") ? number.format(BigInt(value)) : "—";

function Transactions() {
  const [open, setOpen] = useState<string>();
  const list = useQuery({
    queryKey: ["indexer", "transactions"],
    queryFn: () =>
      api<{ transactions: ChainTransaction[] }>("indexer", "/v1/txs?limit=50"),
    refetchInterval: 2_000,
  });
  const registry = useQuery({
    queryKey: ["indexer", "registry-catalog"],
    queryFn: () =>
      api<{ accounts: Registry[] }>(
        "indexer",
        "/v1/registry/accounts?limit=100",
      ),
    refetchInterval: 2_000,
  });
  const rows = list.data?.transactions ?? [];
  const hashes = rows.map((row) => row.hash);
  const receipts = useQuery({
    queryKey: ["sequencer", "receipts", hashes],
    queryFn: () =>
      api<{ receipts: SequencerReceipt[] }>(
        "sequencer",
        "/v1/receipts/lookup",
        jsonPost({ txHashes: hashes }),
      ),
    enabled: hashes.length > 0,
    refetchInterval: 2_000,
  });
  const seqs = new Map(
    receipts.data?.receipts.map(({ txHash, seq }) => [
      txHash.toLowerCase(),
      seq,
    ]),
  );
  const catalog = new Map(
    registry.data?.accounts.map((entry) => [
      entry.address.toLowerCase(),
      entry,
    ]),
  );
  function party(address: string | null) {
    if (!address) return "—";
    const entry = catalog.get(address.toLowerCase());
    return (
      <span>
        <code title={address}>{shortAddress(address)}</code>
        {entry && (
          <small>
            {registryKind[entry.kind]} / VASP {entry.vaspId}
          </small>
        )}
      </span>
    );
  }
  return (
    <>
      {!rows.length && (
        <p className="notice">
          {list.isPending ? "取得中" : "取引がありません。"}
        </p>
      )}
      <ul className="tx-list">
        {rows.map((row) => {
          const people = transactionParticipants(row);
          const operation = transactionOperation(row);
          return (
            <li key={row.hash}>
              <button
                type="button"
                className="tx-summary"
                aria-expanded={open === row.hash}
                onClick={() =>
                  setOpen(open === row.hash ? undefined : row.hash)
                }
              >
                <span className="tx-line">
                  <strong>{operation.title}</strong>
                  <time dateTime={row.timestamp}>
                    {new Date(row.timestamp).toLocaleTimeString("ja-JP")}
                  </time>
                </span>
                {operation.fields.map((field) => (
                  <small key={field.label}>
                    {field.label}:{" "}
                    {field.address ? (
                      <code title={field.value}>
                        {shortAddress(field.value)}
                      </code>
                    ) : (
                      field.value
                    )}
                  </small>
                ))}
                <span className="tx-parties">
                  {party(people.from)}
                  <small className="party-label">
                    {row.kind === "REGISTRY_UPDATE"
                      ? `呼び出し先 ${row.call?.contract ?? ""}`
                      : "宛先"}
                  </small>
                  {party(people.to)}
                </span>
                <span className="tx-line">
                  <span>
                    {transactionAmount(row) ??
                      (seqs.has(row.hash.toLowerCase())
                        ? `通番 ${seqs.get(row.hash.toLowerCase())}`
                        : "—")}
                  </span>
                  <span className="tx-meta">
                    {transactionAmount(row) &&
                      (seqs.has(row.hash.toLowerCase())
                        ? `通番 ${seqs.get(row.hash.toLowerCase())}`
                        : null)}
                    <Status
                      value={row.status === "success" ? "成功" : "failed"}
                    />
                    <Status value={row.safety} />
                  </span>
                </span>
              </button>
              {open === row.hash && (
                <TransactionDetail hash={row.hash} linkToExplorer />
              )}
            </li>
          );
        })}
      </ul>
      <ErrorNotice error={list.error ?? receipts.error} />
    </>
  );
}

function RegistryList() {
  const [after, setAfter] = useState<string>();
  const query = new URLSearchParams({
    limit: "30",
    ...(after && { after }),
  });
  const registry = useQuery({
    queryKey: ["indexer", "registry", query.toString()],
    queryFn: () =>
      api<{ accounts: Registry[]; nextAfter: string | null; partial: boolean }>(
        "indexer",
        `/v1/registry/accounts?${query}`,
      ),
    refetchInterval: 2_000,
  });
  return (
    <>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>アドレス</th>
              <th>VASP</th>
              <th>種別</th>
              <th>状態</th>
              <th>有効期限</th>
            </tr>
          </thead>
          <tbody>
            {registry.data?.accounts.map((entry) => (
              <tr key={entry.address}>
                <td>
                  <code title={entry.address}>
                    {shortAddress(entry.address)}
                  </code>
                </td>
                <td>{entry.vaspId}</td>
                <td>{registryKind[entry.kind]}</td>
                <td>{formatRegistryStatus(entry)}</td>
                <td>{formatRegistryExpiry(entry)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ErrorNotice error={registry.error} />
      {registry.data?.partial && (
        <p className="small-note">取り込み開始以降の履歴を表示。</p>
      )}
      <div className="button-row">
        {after && (
          <button
            type="button"
            className="secondary"
            onClick={() => setAfter(undefined)}
          >
            先頭へ
          </button>
        )}
        {registry.data?.nextAfter && (
          <button
            type="button"
            className="secondary"
            onClick={() => setAfter(registry.data?.nextAfter ?? undefined)}
          >
            次へ
          </button>
        )}
      </div>
    </>
  );
}

function Network({ status }: { status?: ChainStatus }) {
  const sequencer = useQuery({
    queryKey: ["sequencer", "status"],
    queryFn: () =>
      api<{
        lastSeq?: string;
        lastCommittedSeq?: string;
        queueLength?: number;
      }>("sequencer", "/v1/status"),
    refetchInterval: 2_000,
  });
  return (
    <>
      <p className="small-note">
        決済は L2 での実行成功時に確定します。Finalized は L1
        での確定を示します。
      </p>
      <dl className="network-list">
        <div>
          <dt>取り込み済み</dt>
          <dd className="metric">{show(status?.indexedBlock)}</dd>
        </div>
        <div>
          <dt>Unsafe</dt>
          <dd>{show(status?.unsafeBlock)}</dd>
        </div>
        <div>
          <dt>Safe</dt>
          <dd>{show(status?.safeBlock)}</dd>
        </div>
        <div>
          <dt>Finalized</dt>
          <dd>{show(status?.finalizedBlock)}</dd>
        </div>
        <div>
          <dt>登録規則</dt>
          <dd>
            {status ? (status.enforcementEnabled ? "有効" : "無効") : "—"}
          </dd>
        </div>
        <div>
          <dt>Registry バージョン</dt>
          <dd>{show(status?.registryVersion)}</dd>
        </div>
        <div>
          <dt>最新の受付通番</dt>
          <dd>{show(sequencer.data?.lastSeq)}</dd>
        </div>
        <div>
          <dt>処理済みの受付通番</dt>
          <dd>{show(sequencer.data?.lastCommittedSeq)}</dd>
        </div>
        <div>
          <dt>処理待ち</dt>
          <dd>{sequencer.data?.queueLength ?? "—"}</dd>
        </div>
      </dl>
      <ErrorNotice error={sequencer.error} />
    </>
  );
}

export function ChainPanel() {
  const [tab, setTab] = useState<Tab>("transactions");
  const index = useQuery({
    queryKey: ["indexer", "status"],
    queryFn: () => api<ChainStatus>("indexer", "/v1/status"),
    refetchInterval: 2_000,
  });
  return (
    <aside className="chain-panel" aria-label="チェーン表示">
      <div className="chain-heading">
        <h2>チェーン表示</h2>
        <span
          className={
            index.isError ? "connection connection-error" : "connection"
          }
        >
          {index.isError
            ? "接続を確認中"
            : index.isPending
              ? "取得中"
              : "接続中"}
        </span>
      </div>
      <fieldset className="chain-tabs">
        <legend className="visually-hidden">チェーンの表示</legend>
        {tabs.map(([key, label]) => (
          <button
            type="button"
            key={key}
            aria-pressed={tab === key}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </fieldset>
      <div className="chain-content">
        {tab === "transactions" && <Transactions />}
        {tab === "registry" && <RegistryList />}
        {tab === "network" && <Network status={index.data} />}
      </div>
    </aside>
  );
}
