"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { ApiError, api } from "./api";
import { ErrorNotice, jsonPost, reason, Section, Status } from "./ui";

type Result = {
  id?: string;
  status: string;
  txHash?: string | null;
  errorCode?: string | null;
};

export function DemoTestTransaction({
  service,
  headers,
  busy,
}: {
  service: "vasp-a" | "vasp-b" | "demo";
  headers?: Record<string, string>;
  busy?: boolean;
}) {
  const send = useMutation({
    mutationFn: () =>
      api<Result>(
        service,
        service === "demo"
          ? "/v1/attacker/test-transaction"
          : "/v1/me/test-transaction",
        jsonPost(undefined, headers),
      ),
  });
  const id = send.data?.id;
  const progress = useQuery({
    queryKey: [service, "test-transaction", id],
    queryFn: () => api<Result>(service, `/v1/me/transfers/${id}`, { headers }),
    enabled: Boolean(id),
    refetchInterval: ({ state }) =>
      state.data?.status === "confirmed" || state.data?.status === "failed"
        ? false
        : 2_000,
  });
  const result = progress.data ?? send.data;
  const pending =
    Boolean(id) &&
    result?.status !== "confirmed" &&
    result?.status !== "failed";

  return (
    <Section title="トランザクション送信の検証">
      <p className="small-note">自分のアドレス宛てに 0 tJPY を送信します。</p>
      <button
        type="button"
        className="secondary"
        disabled={busy || send.isPending || pending}
        onClick={() => send.mutate()}
      >
        テスト取引を送信
      </button>
      <div aria-live="polite">
        {send.isPending && <p className="small-note">送信中…</p>}
        {result && !send.isPending && (
          <div className="operation">
            <Status
              value={result.status === "created" ? "処理中" : result.status}
            />
            {result.errorCode && <span>{reason(result.errorCode)}</span>}
            {result.txHash && (
              <Link href={`/explorer?q=${result.txHash}`}>取引を確認</Link>
            )}
          </div>
        )}
        <ErrorNotice error={send.error ?? progress.error} />
        {send.error instanceof ApiError &&
          send.error.code === "SENDER_NOT_ALLOWED" && (
            <code>SENDER_NOT_ALLOWED</code>
          )}
      </div>
    </Section>
  );
}
