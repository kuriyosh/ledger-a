# 署名付き依頼と実行結果の照合

[Gateway](gateway.md) は複数の VASP から依頼を受け取る。同じ VASP の顧客同士でも、どちらの依頼が先に届くかは問わない。**同じ署名者の操作は取引連鎖ハッシュで、ネットワークに受け付けた後の順序は Sequencer の受付証で検証する。**

## 依頼 ID と再送

VASP は UUIDv7 の `requestId` を依頼者、操作種別、依頼内容にひも付ける。同じ依頼の再送には既存の状態を返す。依頼内容が違えば `409 Conflict` とし、他の依頼者には既存の情報を開示しない。Gateway と Sequencer では `(vaspId, requestId)` で依頼を識別する。

## ハッシュと署名

[ForwardRequest](../packages/shared/src/forward-request.ts) は EIP-712 で署名する。ドメインは `ledgerA Forwarder`、バージョンは `2`、`verifyingContract` は当該チェーンの [LedgerForwarder](../contracts/src/LedgerForwarder.sol) である。

```text
ForwardRequest(address from,address to,uint256 value,uint256 gas,bytes32 prevChainHash,bytes16 requestId,uint48 deadline,bytes data)
```

`requestId` は UUID のハイフンを除いた 16 バイト。署名対象のダイジェストが次の取引連鎖ハッシュになる。初期値はゼロで、署名者ごとに全通貨で 1 本を共有する。通常の操作は `to` と `data` で指定する。キャンセルだけは `to` がゼロアドレス、`gas` が 0、`data` が空で、外部コントラクトを呼ばない。どちらも `value` は 0 である。

管理通貨を支払う両替では、顧客が `approve`、`exchange` または `exchangeTransfer`、残りの承認枠をゼロにする `approve` をまとめて署名する。両替事業者の自己勘定は、条件の登録時に各通貨の在庫承認枠と `setTerms` を一括で署名する。各操作のダイジェストを配列順に連結して Keccak-256 を計算し、これを `requestsHash` とする。各署名者は `ForwardBatch(address from,bytes32 requestsHash)` に署名する。同じ署名者が複数回登場してもハッシュは 1 回だけ進む。承認だけを取り出して実行することはできない。

Mock USDC を支払う顧客は、[両替指図のハッシュ](../packages/shared/src/quote.ts)を nonce に使い、`ReceiveWithAuthorization` にも署名する。受取先は `ExchangeExecutor` に限定する。両替指図のハッシュにはチェーン ID、執行コントラクト、事業者、在庫口座、支払者、最終受取人、通貨ペア、数量条件、期限、乱数を含める。異なる VASP の顧客宛てでは、受取側が同じハッシュを参照 ID とする `ExchangeAttestation` に署名する。送付側はこの承認をオフチェーンで検証し、両替の呼び出しには含めない。

## Gateway への提出

VASP は署名を含む `execute` または `executeAll` の calldata を `input` とし、`payloadHash = keccak256(input)` を計算する。[代理送信依頼](../packages/shared/src/intent.ts)の署名ドメインは `ledgerA Relay`、バージョンは `1`。チェーン ID、Forwarder のアドレス、ネットワーク固有の salt を使う。

```text
RelayRequest(uint32 vaspId,bytes16 requestId,address sender,bytes32 payloadHash,uint48 deadline)
```

VASP はこの依頼とダイジェスト `intentHash`、署名、`input` を自社の PostgreSQL に保存してから `POST /v1/relays` に送る。

| 記録 | 照合する内容 |
| --- | --- |
| `ledgera_ackIntent` | VASP の署名と Gateway の受領署名。同じ依頼への再応答は元の記録を返す。 |
| `ledgera_rejectIntent` | Gateway の署名付き拒否理由、事前実行の起点となる最新 L2 ブロック、ガス上限。 |
| `ledgera_submitIntent` | Gateway が署名した生取引、取引ハッシュと依頼の対応、送信元の所属、Forwarder の直前ハッシュ。 |
| `ledgera_getIntent` | `intentHash` または `(vaspId, requestId)` で受領と処理結果を照会する。 |
| `ledgera_getReceipt` | 受付通番、受付時刻、直前の受付ハッシュ、送信者、署名、生取引を確認する。 |

VASP は受付証の署名と取引ハッシュを検証し、生取引から復元した送信者、送信先、calldata を照合する。送金の確定時には実行レシートの `ChainHashUpdated` と `Transfer` が署名した内容と一致することを確認する。受付証だけでは送金の成功を意味しない。

## 連続送金と失敗時の処理

[送金サービス](../services/vasp/src/transfers.ts)は、先行送金が受付済みであれば、確定前でも次の依頼に署名できる。[予約処理](../services/vasp/src/db/pending.ts)では顧客単位で競合を防ぎ、署名済みの内容、前後のハッシュ、出金予約、監査記録を同じ DB トランザクションで保存する。予約額は通貨別に集計し、未確定入金を利用可能残高に加えない。

通信断では同じ署名のまま照合を続ける。署名済みの送金に失敗した場合、後続を再署名しない。提出済みの取引を追跡し、成功した分を確定ハッシュに反映した後、顧客鍵でキャンセルに署名する。キャンセルの成立とハッシュの更新を確認してから、失敗した送金の予約を解放する。[設計書の例](architecture.md#先行取引が失敗したとき)も参照。

## 監査人向けの読み取り専用 API

`GET /vasp/v1/audit/intents` は監査専用の Bearer キーを要求し、署名済みの依頼を UUID 順に最大 1,000 件返す。続きは最後の依頼 ID を `?after=<requestId>` に指定する。この並び順はページ取得用であり、実行順の証明には使わない。

OP Stack では、拒否された依頼の署名期限を Finalized ブロックの時刻が過ぎた後、監査専用の `GET /vasp/v1/audit/intents/:id/rejection` から元の calldata を取得できる。それまでは署名済みの呼び出しを返さない。Auditor は拒否・期限切れの根拠となるブロックが Finalized に達するまで検証を保留し、その後に正規チェーンとの一致を再確認する。Auditor は依頼のハッシュとガス上限を確認し、拒否証明のブロックで同じ呼び出しを再実行して理由を照合する。

[Auditor](../services/auditor/src/intents.ts) は VASP の署名と Sequencer の `ledgera_getIntentLog`、署名付き受付証を照合する。受領後も未提出の依頼や、受付証に対応する提出記録の欠落を調べる。VASP 内でしか記録していない依頼の削除や、異なる署名者の受付前の順番は検証できない。
