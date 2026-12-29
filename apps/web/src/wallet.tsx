"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "./api";
import { browserKey } from "./browser";
import { SwapHistory, type SwapRow } from "./swap-history";
import {
  baseAmount,
  displayAmount,
  ErrorNotice,
  formData,
  jsonPost,
  reason,
  Section,
  Status,
  shortAddress,
} from "./ui";
import {
  type ExchangeToken,
  exchangeTokens,
  WalletBalances,
  type WalletSummary,
} from "./wallet-balances";

type Token = "JPYLA" | "USDLA";
type Customer = {
  id: string;
  familyName: string;
  givenName: string;
  kycStatus: string;
  address: string | null;
};
type Operation = {
  requestId: string;
  id: string;
  status: string;
  receiptSeq: string | null;
  txHash: string | null;
  errorCode: string | null;
  direction?: "in" | "out";
  amount?: string;
  token?: string;
};
type Quote = {
  quoteId: string;
  vaspId: number;
  recipient: string;
  sellAmount: string;
  buyAmount: string;
  rate: string;
  expiresAt: string;
};
const terminal = new Set([
  "confirmed",
  "failed",
  "expired",
  "cancelled",
  "rejected",
  "tr_rejected",
  "tr_expired",
]);
const symbols: Token[] = ["JPYLA", "USDLA"];
const fields = (form: FormData) =>
  Object.fromEntries(
    [...form.entries()].map(([key, value]) => [key, String(value)]),
  );

function Login({
  bank,
  onSession,
}: {
  bank: "a" | "b";
  onSession: (token: string) => void;
}) {
  const service = `vasp-${bank}`;
  const [mode, setMode] = useState<"login" | "open">("login");
  const [email, setEmail] = useState("");
  const login = useMutation({
    mutationFn: async (input: Record<string, string>) => {
      if (mode === "open") await api(service, "/v1/customers", jsonPost(input));
      return api<{ token: string }>(
        service,
        "/v1/session",
        jsonPost({ email: input.email }),
      );
    },
    onSuccess: (data) => onSession(data.token),
  });
  return (
    <Section title={mode === "login" ? "ログイン" : "口座開設"}>
      <div className="button-row">
        <button
          type="button"
          className="secondary"
          aria-pressed={mode === "login"}
          onClick={() => {
            login.reset();
            setMode("login");
          }}
        >
          ログイン
        </button>
        <button
          type="button"
          className="secondary"
          aria-pressed={mode === "open"}
          onClick={() => {
            login.reset();
            setMode("open");
          }}
        >
          口座開設
        </button>
      </div>
      <form
        className="form-grid"
        onSubmit={(event) => login.mutate(fields(formData(event)))}
      >
        {mode === "open" && (
          <>
            <label>
              姓<input name="familyName" required />
            </label>
            <label>
              名<input name="givenName" required />
            </label>
            <label>
              生年月日
              <input name="dateOfBirth" type="date" required />
            </label>
            <label>
              国
              <select name="country" defaultValue={bank === "a" ? "JP" : "SG"}>
                <option value="JP">日本</option>
                <option value="SG">シンガポール</option>
              </select>
            </label>
            <label className="full">
              住所
              <input name="addressLine" required />
            </label>
          </>
        )}
        <label className="full">
          メールアドレス
          <input
            name="email"
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
        </label>
        <div className="full button-row">
          <button type="submit" disabled={login.isPending}>
            {mode === "open" ? "申請する" : "ログイン"}
          </button>
        </div>
      </form>
      <ErrorNotice error={login.error} />
    </Section>
  );
}

function Progress({
  service,
  path,
  first,
  headers,
}: {
  service: string;
  path: string;
  first: Operation;
  headers: HeadersInit;
}) {
  const auth = new Headers(headers).get("Authorization") ?? "";
  const route = `/v1/me/requests/${first.requestId}`;
  const cache = useQueryClient();
  const result = useQuery({
    queryKey: [service, "wallet", auth, path, first.id],
    queryFn: () => api<Operation>(service, route, { headers }),
    initialData: first,
    refetchInterval: (q) =>
      terminal.has(q.state.data?.status ?? "") ? false : 5000,
  });
  const row = result.data;
  const done = terminal.has(row.status);
  useEffect(() => {
    if (done) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function subscribe() {
      const response = await fetch(`/api/${service}${route}`, {
        headers: { Authorization: auth, Accept: "text/event-stream" },
        signal,
      });
      if (!response.ok || !response.body) return;
      const reader = response.body
        .pipeThrough(new TextDecoderStream())
        .getReader();
      let buffer = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
        buffer += chunk.value;
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          if (!frame.startsWith("data: ")) continue;
          const update: Operation = JSON.parse(frame.slice(6));
          if (signal.aborted) return;
          cache.setQueryData([service, "wallet", auth, path, first.id], update);
          if (terminal.has(update.status)) {
            void cache.invalidateQueries({ queryKey: [service, "wallet"] });
            return;
          }
        }
      }
    }
    let timer: ReturnType<typeof setTimeout>;
    const connect = () => {
      void subscribe()
        .catch(() => {})
        .finally(() => {
          if (!signal.aborted) timer = setTimeout(connect, 1000);
        });
    };
    connect();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [service, route, auth, cache, path, first.id, done]);
  return (
    <div className="operation" aria-live="polite">
      <Status value={row.status} />
      {row.receiptSeq && <span>通番 {row.receiptSeq}</span>}
      {row.txHash && <code title={row.txHash}>{shortAddress(row.txHash)}</code>}
      {row.errorCode && <span>{reason(row.errorCode)}</span>}
      <ErrorNotice error={result.error} />
    </div>
  );
}

function TransferForm({
  service,
  headers,
  busy,
}: {
  service: string;
  headers: HeadersInit;
  busy: boolean;
}) {
  const cache = useQueryClient();
  const retry = useRef<{ body: string; requestId: string }>(undefined);
  const transfer = useMutation({
    mutationFn: (form: Record<string, string>) => {
      const body = JSON.stringify(form);
      if (retry.current?.body !== body)
        retry.current = { body, requestId: browserKey() };
      return api<Operation>(
        service,
        "/v1/me/transfers",
        jsonPost(
          {
            requestId: retry.current.requestId,
            toAddress: form.address,
            token: form.token,
            amount: baseAmount(form.amount),
            ...(form.familyName || form.givenName
              ? {
                  beneficiaryName: {
                    primaryIdentifier: form.familyName,
                    secondaryIdentifier: form.givenName,
                  },
                }
              : {}),
          },
          headers,
        ),
      );
    },
    onSuccess: () => {
      retry.current = undefined;
      return cache.invalidateQueries({ queryKey: [service, "wallet"] });
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status < 500)
        retry.current = undefined;
    },
  });
  return (
    <Section title="送金">
      <form
        className="form-grid"
        onSubmit={(event) => transfer.mutate(fields(formData(event)))}
      >
        <label className="full">
          宛先アドレス
          <input name="address" placeholder="0x…" required />
        </label>
        <label>
          受取人の姓
          <input name="familyName" />
        </label>
        <label>
          受取人の名
          <input name="givenName" />
        </label>
        <label>
          トークン
          <select name="token">
            {symbols.map((symbol) => (
              <option key={symbol}>{symbol}</option>
            ))}
          </select>
        </label>
        <label>
          金額
          <input name="amount" inputMode="decimal" required />
        </label>
        <div className="full button-row">
          <button type="submit" disabled={busy || transfer.isPending}>
            送る
          </button>
          <span className="small-note">手数料 0 円</span>
        </div>
      </form>
      <ErrorNotice error={transfer.error} />
      {transfer.data && (
        <Progress
          key={transfer.data.id}
          service={service}
          path="/v1/me/transfers"
          first={transfer.data}
          headers={headers}
        />
      )}
    </Section>
  );
}

function SwapForm({
  service,
  headers,
  busy,
}: {
  service: string;
  headers: HeadersInit;
  busy: boolean;
}) {
  const cache = useQueryClient();
  const [sell, setSell] = useState<ExchangeToken>("JPYLA");
  const [buy, setBuy] = useState<ExchangeToken>("USDLA");
  const [transfer, setTransfer] = useState(false);
  const [exactOutput, setExactOutput] = useState(true);
  const [time, setTime] = useState(0);
  const quote = useMutation({
    mutationFn: (input: Record<string, string>) =>
      api<Quote>(
        service,
        "/v1/me/swaps/quote",
        jsonPost(
          {
            sellToken: sell,
            buyToken: buy,
            vaspId: Number(input.provider),
            [exactOutput ? "buyAmount" : "sellAmount"]: baseAmount(
              input.amount,
            ),
            ...(transfer && {
              recipient: input.recipient,
              beneficiaryName: {
                primaryIdentifier: input.family,
                secondaryIdentifier: input.given,
              },
            }),
          },
          headers,
        ),
      ),
    onSuccess: () => setTime(Date.now()),
  });
  const swapIds = useRef(new Map<string, string>());
  const execute = useMutation({
    mutationFn: (input: { quoteId: string }) =>
      api<Operation>(
        service,
        "/v1/me/swaps",
        jsonPost(
          {
            quoteId: input.quoteId,
            requestId:
              swapIds.current.get(input.quoteId) ??
              swapIds.current
                .set(input.quoteId, browserKey())
                .get(input.quoteId),
          },
          headers,
        ),
      ),
    onSuccess: () => cache.invalidateQueries({ queryKey: [service, "wallet"] }),
  });
  useEffect(() => {
    if (!quote.data) return;
    const timer = setInterval(() => setTime(Date.now()), 250);
    return () => clearInterval(timer);
  }, [quote.data]);
  const offer = quote.data;
  const seconds = offer
    ? Math.max(0, Math.ceil((Date.parse(offer.expiresAt) - time) / 1_000))
    : 0;

  return (
    <Section title="両替・異通貨送金">
      <form
        className="form-grid"
        onChange={() => {
          execute.reset();
          quote.reset();
        }}
        onSubmit={(event) => {
          const input = fields(formData(event));
          execute.reset();
          quote.mutate(input);
        }}
      >
        <label>
          両替事業者
          <select
            name="provider"
            defaultValue={service === "vasp-b" ? "2" : "1"}
            disabled={quote.isPending || execute.isPending}
          >
            <option value="1">VASP A</option>
            <option value="2">VASP B</option>
          </select>
        </label>
        <label>
          受取人
          <select
            value={transfer ? "other" : "self"}
            disabled={quote.isPending || execute.isPending}
            onChange={(e) => setTransfer(e.target.value === "other")}
          >
            <option value="self">本人（両替）</option>
            <option value="other">第三者（異通貨送金）</option>
          </select>
        </label>
        {transfer && (
          <>
            <label className="full">
              受取人のアドレス
              <input
                name="recipient"
                required
                disabled={quote.isPending || execute.isPending}
              />
            </label>
            <label>
              受取人の姓
              <input
                name="family"
                required
                disabled={quote.isPending || execute.isPending}
              />
            </label>
            <label>
              受取人の名
              <input
                name="given"
                required
                disabled={quote.isPending || execute.isPending}
              />
            </label>
          </>
        )}
        <label>
          支払通貨
          <select
            value={sell}
            disabled={quote.isPending || execute.isPending}
            onChange={(e) => {
              if (e.target.value === buy) setBuy(sell);
              setSell(e.target.value as ExchangeToken);
            }}
          >
            {exchangeTokens.map((t) => (
              <option key={t} value={t}>
                {t === "mockUsdc" ? "Mock USDC" : t}
              </option>
            ))}
          </select>
        </label>
        <label>
          受取通貨
          <select
            value={buy}
            disabled={quote.isPending || execute.isPending}
            onChange={(e) => setBuy(e.target.value as ExchangeToken)}
          >
            {exchangeTokens
              .filter((t) => t !== sell)
              .map((t) => (
                <option key={t} value={t}>
                  {t === "mockUsdc" ? "Mock USDC" : t}
                </option>
              ))}
          </select>
        </label>
        <label>
          金額の指定
          <select
            disabled={quote.isPending || execute.isPending}
            value={exactOutput ? "buy" : "sell"}
            onChange={(e) => setExactOutput(e.target.value === "buy")}
          >
            <option value="buy">受取額を固定</option>
            <option value="sell">支払額を固定</option>
          </select>
        </label>
        <label>
          {exactOutput ? "受取額" : "支払額"}（{exactOutput ? buy : sell}）
          <input
            name="amount"
            inputMode="decimal"
            disabled={quote.isPending || execute.isPending}
            required
          />
        </label>
        <div className="full button-row">
          <button
            type="submit"
            disabled={busy || quote.isPending || execute.isPending}
          >
            見積もりを取得
          </button>
        </div>
      </form>
      <ErrorNotice error={quote.error} />
      {offer && (
        <div className="quote">
          <p>
            支払額{exactOutput ? "（上限）" : ""}：
            {displayAmount(offer.sellAmount)} {sell} → 受取額
            {!exactOutput ? "（下限）" : ""}：{displayAmount(offer.buyAmount)}{" "}
            {buy}
          </p>
          <p>
            VASP {offer.vaspId === 1 ? "A" : "B"} · 1 {sell} = {offer.rate}{" "}
            {buy} · 残り {seconds} 秒
          </p>
          <p>
            受取人：<code>{offer.recipient}</code>
          </p>
          <div className="button-row">
            <button
              type="button"
              disabled={
                seconds === 0 ||
                busy ||
                execute.isPending ||
                Boolean(execute.data)
              }
              onClick={() => execute.mutate({ quoteId: offer.quoteId })}
            >
              {transfer ? "異通貨送金を依頼する" : "両替を依頼する"}
            </button>
          </div>
        </div>
      )}
      <ErrorNotice error={execute.error} />
      {execute.data && (
        <p role="status">
          依頼を受け付けました。両替・異通貨送金履歴で確認できます。
        </p>
      )}
    </Section>
  );
}

function Account({
  bank,
  token,
  signOut,
}: {
  bank: "a" | "b";
  token: string;
  signOut: () => void;
}) {
  const service = `vasp-${bank}` as const;
  const headers = { Authorization: `Bearer ${token}` };
  const me = useQuery({
    queryKey: [service, "wallet", token, "profile"],
    queryFn: () => api<Customer>(service, "/v1/me", { headers }),
    refetchInterval: 2_000,
    retry: false,
  });
  const ready = me.data?.kycStatus === "approved" && Boolean(me.data.address);
  const balances = useQuery({
    queryKey: [service, "wallet", token, "balances"],
    queryFn: () =>
      api<WalletSummary>(service, "/v1/me/balances?details=1", {
        headers,
      }),
    enabled: ready,
    refetchInterval: 2_000,
  });
  const transfers = useQuery({
    queryKey: [service, "wallet", token, "transfers"],
    queryFn: () =>
      api<{ transfers: Operation[] }>(service, "/v1/me/transfers?limit=12", {
        headers,
      }),
    enabled: ready,
    refetchInterval: 2_000,
  });
  const swaps = useQuery({
    queryKey: [service, "wallet", token, "swaps"],
    queryFn: () =>
      api<{ swaps: SwapRow[] }>(service, "/v1/me/swaps?limit=100", {
        headers,
      }),
    enabled: ready,
    refetchInterval: 2_000,
  });
  const busy = Boolean(
    transfers.data?.transfers.some(
      (row) =>
        row.direction === "out" &&
        [
          "created",
          "tr_pending",
          "tr_approved",
          "submitting",
          "pending",
        ].includes(row.status),
    ) ||
      swaps.data?.swaps.some((row) =>
        ["submitting", "submitted"].includes(row.status),
      ),
  );
  const swapBusy =
    busy ||
    Boolean(
      transfers.data?.transfers.some(
        (row) => row.direction === "out" && row.status === "submitted",
      ),
    );
  useEffect(() => {
    if (me.error instanceof ApiError && me.error.status === 401) signOut();
  }, [me.error, signOut]);
  return (
    <>
      <div className="account-bar">
        <div>
          <strong>
            {me.data ? `${me.data.familyName} ${me.data.givenName}` : "口座"}
          </strong>
          {me.data && <Status value={me.data.kycStatus} />}
        </div>
        <button type="button" className="secondary" onClick={signOut}>
          ログアウト
        </button>
      </div>
      <ErrorNotice error={me.error} />
      {me.data?.kycStatus === "provisional" && (
        <p className="notice">登録が確定すると、送金や両替を利用できます。</p>
      )}
      {ready && me.data?.address && (
        <>
          <WalletBalances
            balances={balances.data}
            address={me.data.address}
            error={balances.error}
          />
          <TransferForm service={service} headers={headers} busy={busy} />
          <SwapForm service={service} headers={headers} busy={swapBusy} />
          <Section title="両替・異通貨送金履歴">
            {swaps.data && <SwapHistory rows={swaps.data.swaps} />}
            <ErrorNotice error={swaps.error} />
          </Section>
          <Section title="送金・入金履歴">
            {!transfers.data?.transfers.length && (
              <p className="notice">取引はまだありません。</p>
            )}
            <ul className="history">
              {transfers.data?.transfers.map((row) => (
                <li key={row.id}>
                  <span>
                    {row.direction === "in" ? "入金" : "送金"}{" "}
                    {row.amount && displayAmount(row.amount)} {row.token}
                  </span>
                  <Status value={row.status} />
                  {row.errorCode && <span>{reason(row.errorCode)}</span>}
                </li>
              ))}
            </ul>
            <ErrorNotice error={transfers.error} />
          </Section>
        </>
      )}
    </>
  );
}

export function Wallet({ bank }: { bank: "a" | "b" }) {
  const key = `ledgera:wallet:${bank}`;
  const cache = useQueryClient();
  const [token, setToken] = useState<string | null>();
  useEffect(() => {
    setToken(sessionStorage.getItem(key));
  }, [key]);
  function signIn(value: string) {
    sessionStorage.setItem(key, value);
    setToken(value);
  }
  function signOut() {
    sessionStorage.removeItem(key);
    cache.removeQueries({ queryKey: [`vasp-${bank}`, "wallet"] });
    setToken(null);
  }
  return (
    <section className="role-picker">
      <p className="section-label">VASP {bank.toUpperCase()}</p>
      <h1>ウォレット</h1>
      {token === undefined ? (
        <p className="notice">セッションを確認中</p>
      ) : token ? (
        <Account bank={bank} token={token} signOut={signOut} />
      ) : (
        <Login bank={bank} onSession={signIn} />
      )}
    </section>
  );
}
