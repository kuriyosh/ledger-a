# コードをたどる

> 受付ログの記録と L2 の確定は別の処理です。環境構成と確定段階は [OP Stack DevNet](op-stack.md) を参照してください。

## はじめに

この文書は、ledgerA の処理を「フロー」ごとに分けて説明する。処理の起点となる関数（エントリポイント）を示し、そこから呼ばれる関数を順にたどる。業務の背景は [概要](overview.md)、構成要素の役割は [アーキテクチャ](architecture.md) に書いてあるので、先に読んでおくと追いやすい。

各フローは次の順で読む。

| 項目 | 内容 |
| --- | --- |
| きっかけ | 誰が何をすると、この処理が始まるか |
| エントリポイント | 最初に動く関数と、その定義場所 |
| 呼び出しの全体像 | 関数の呼び出し順を木の形で示したもの |
| 順にたどる | 各関数が何を確かめ、次に何を呼ぶか |

`services/vasp/src/http.ts:155` は、そのファイルの 155 行目を指す。関数名には定義行へのリンクを、HTTP ルートにはハンドラの登録行へのリンクを付けた。入力値の検証や型変換のような小さな共通関数は取り上げない。

各サービスは [Compose](../docker-compose.op.yml) で指定する RPC に接続する。受付サービスが取引を PostgreSQL に記録し、op-reth に送信する。

### 用語

| 用語 | 意味 |
| --- | --- |
| VASP | 顧客の口座と鍵を預かる事業者。VASP A と VASP B の 2 社がある。 |
| 代理送信 | Gateway が署名付き依頼を外側の取引に包み、全 VASP 共通の鍵で署名してガス代を払う。 |
| Sequencer | OP Stack の L2 ブロックを作る。アプリの受付サービスはその手前で受付順を管理する。 |
| 受付ログ | PostgreSQL の `admission.journal` に取引の受付、代理送信依頼の受領・判定を記録する。業務上の確定は L2 の実行結果に従う。 |
| 受付証 | 通番などに Sequencer が署名した記録。実行が成功したかどうかは示さない。 |
| 実行レシート | ブロックに入った取引の成否・ガス使用量・イベントを示す Ethereum 形式の記録。 |
| ワーカー | HTTP の応答とは別に動くループ。DB の未完了処理を進める。 |

## リポジトリの地図

| 場所 | 担当する処理 |
| --- | --- |
| [apps/web](../apps/web) | 顧客・事業者・監査者の画面、各サービスへの HTTP 中継 |
| [services](../services) | VASP、Gateway、コンソーシアム、Indexer、監査、発行体デモ |
| [contracts/src](../contracts/src) | 登録簿、トークン、代理送信、交換 |
| [packages](../packages) | ABI、配備設定、受付証と署名データの共通処理 |
| [chain/execution](../chain/execution) | 受付サービス、監査ログ、RPC、OP アダプター |
| [chain/scripts](../chain/scripts) | L1・L2 の起動、配備、動作検証、ローカル E2E |

## 読む前に知っておくこと

### サービスごとの入口

アプリの起動ファイルは HTTP のルートとワーカーを組み立てる。

| サービス | 起動ファイル | HTTP ルートの定義 | ワーカー |
| --- | --- | --- | --- |
| VASP | [services/vasp/src/index.ts](../services/vasp/src/index.ts) | [vaspApp](../services/vasp/src/http.ts#L79)、[disclosureRoutes](../services/vasp/src/disclosures.ts#L153)、[監査用ルート](../services/vasp/src/intents.ts#L298)、[treasuryRoutes](../services/vasp/src/treasury.ts#L11) | [代理送信の再試行・登録・送金と交換・AML の 4 本](../services/vasp/src/index.ts#L131) |
| Gateway | [services/gateway/src/index.ts](../services/gateway/src/index.ts) | [POST /v1/relays](../services/gateway/src/index.ts#L313) | [reconcile](../services/gateway/src/index.ts#L337) が送信を再開し、確定後にガス代を精算する |
| 受付サービス | [`chain/execution/node.ts`](../chain/execution/node.ts) の `startNode` | [`chain/execution/rpc.ts`](../chain/execution/rpc.ts) の `rpcServer` | L2 への送信と取り込み確認。 [`chain/execution/node.ts`](../chain/execution/node.ts) の `run` |
| コンソーシアム | [`services/consortium/src/index.ts`](../services/consortium/src/index.ts) | [`services/consortium/src/http.ts:37`](../services/consortium/src/http.ts#L37) の `consortiumApp` | Safe 操作の再開。[`services/consortium/src/index.ts:34`](../services/consortium/src/index.ts#L34) で開始 |
| demo-tools | [`services/demo-tools/src/index.ts`](../services/demo-tools/src/index.ts) | 同じファイルに直接定義 | なし |
| 監査 | [`services/auditor/src/index.ts`](../services/auditor/src/index.ts) | [`services/auditor/src/http.ts:25`](../services/auditor/src/http.ts#L25) の `auditorApp`、[`services/auditor/src/trace.ts:107`](../services/auditor/src/trace.ts#L107) の `traceRoutes` | [受付順の監査](../services/auditor/src/index.ts#L33) と [代理送信依頼の監査](../services/auditor/src/index.ts#L47) |
| Indexer | [`services/indexer/src/index.ts`](../services/indexer/src/index.ts) | [`services/indexer/src/http.ts:78`](../services/indexer/src/http.ts#L78) の `indexerRoutes` | 確定ブロックの同期。[`services/indexer/src/index.ts:80`](../services/indexer/src/index.ts#L80) で開始 |

### 画面からサービスまで

通常の API 呼び出しでは、ブラウザは [`apps/web/src/api.ts:12`](../apps/web/src/api.ts#L12) の `api` で `/api/<サービス名>/<パス>` を呼ぶ。Next.js 側では [`apps/web/app/api/[service]/[...segments]/route.ts:7`](../apps/web/app/api/%5Bservice%5D/%5B...segments%5D/route.ts#L7) の `handle` が受け取り、[`apps/web/src/api-proxy.ts:169`](../apps/web/src/api-proxy.ts#L169) の `proxyApi` を呼ぶ。`proxyApi` はサービス名・パス・HTTP メソッドを許可表と照合し、管理者向け API には管理者トークンを付けて、対象のサービスへ転送する。

この中継はすべての画面操作で同じなので、以降のフローでは、HTTP から始まる処理はサービスがリクエストを受け取ったところをエントリポイントとする。

### 署名済み取引を送る二つの経路

| 経路 | 呼び出し側の処理 | 使う場面 |
| --- | --- | --- |
| サービス自身が取引を組み立てる | [`packages/shared/src/sequencer.ts:74`](../packages/shared/src/sequencer.ts#L74) の `rawSequencer.submit` が保存済みの生取引を送る。 | 発行、Safe の操作 |
| Gateway が代理送信する | [VASP の `forward`](../services/vasp/src/intents.ts#L239) が依頼を保存し、Gateway の [POST /v1/relays](../services/gateway/src/index.ts#L313) に渡す。 | KYC 登録・停止・再開、振替、送金、キャンセル、交換条件の登録と交換 |

直接送信には `ledgera_sendRawTransaction`、代理送信には `ledgera_submitIntent` を使う。どちらも[フロー 7](#7-sequencer-の受付)の `admit` で受付通番が決まる。

### 依頼 ID と取引の順序

同じ依頼を再送するときは `requestId`（UUIDv7）を変えない。VASP の [claim](../services/vasp/src/intents.ts#L41) は依頼者・操作の種類・入力のハッシュを `requests` に記録する。同じ ID で内容が異なる場合は `REQUEST_CONFLICT`（HTTP 409）を返す。

| 値 | 何を識別するか |
| --- | --- |
| `requestId` | VASP が受け付けた業務操作。送付側の送金 ID は `tr_<requestId>`、交換 ID は見積もりの `quoteId`。 |
| `intentHash` | VASP が署名した代理送信依頼。Gateway から応答がなくても Sequencer に照会できる。 |
| `prevChainHash` | 署名者ごとに記録する、最後に成功した依頼のハッシュ。連続送金では、先行する依頼が成功した場合の値を使って次の依頼に署名する。 |
| `txHash` と `seq` | 外側の取引のハッシュと、Sequencer が全送信者を通じて割り当てる受付通番。 |

署名者ごとの実行順とネットワーク全体の受付順は別である。VASP 内の全口座に共通する送信順を検証するわけではない。署名対象と照合方法は[署名付き依頼と実行結果の照合](vasp-intent.md)を参照。

## フローの一覧

| フロー | きっかけ | エントリポイント |
| --- | --- | --- |
| [1. 口座開設](#1-口座開設) | 顧客が口座開設を申し込む | VASP の `POST /v1/customers` |
| [2. KYC の承認とチェーンへの登録](#2-kyc-の承認とチェーンへの登録) | VASP 管理者が KYC を承認する | VASP の `POST /v1/admin/customers/:id/kyc/approve` |
| [3. JPYLA と USDLA の発行](#3-jpyla-と-usdla-の発行) | VASP 管理者が発行体に発行を依頼する | demo-tools の `POST /v1/treasury/:vasp/issue` |
| [4. 自己勘定から顧客への振替](#4-自己勘定から顧客への振替) | VASP 管理者が顧客に入金する | demo-tools の `POST /v1/treasury/:vasp/deposit` |
| [5. 送金](#5-送金) | 顧客が送金を依頼する | VASP の `POST /v1/me/transfers` と送金ワーカー |
| [6. 両替と異通貨送金](#6-両替と異通貨送金) | 顧客が見積もりを取り、交換を依頼する | VASP の `POST /v1/me/swaps/quote`、`POST /v1/me/swaps` と送金ワーカー |
| [7. Sequencer の受付](#7-sequencer-の受付) | Gateway が代理送信するか、サービスが直接送信する | `POST /rpc` の `dispatch` |
| [8. ブロックの実行と確定](#8-ブロックの実行と確定) | 受付済みの取引がある | `pump` と `wait` |
| [9. AML アラートと口座遮断](#9-aml-アラートと口座遮断) | 入金を検知し、VASP 管理者が遮断を申請する | VASP の AML ワーカー、`POST /v1/admin/alerts/:id/request-freeze`、コンソーシアムの `POST /v1/proposals/:id/approve` |
| [10. 受付順の監査](#10-受付順の監査) | 一定間隔、または監査者の再検査 | `poll` と `POST /v1/fifo/run`。代理送信依頼は別の `auditIntents` で監査 |
| [11. アドレスの追跡と氏名の開示請求](#11-アドレスの追跡と氏名の開示請求) | 監査者がアドレスを調べ、氏名の開示を求める | 監査の `GET /v1/trace/:address`、`POST /v1/disclosures` |
| [12. 受付サービスの再起動](#12-受付サービスの再起動) | 受付サービスが起動する | `openSequencer` の `replay` |
| [13. Indexer の取り込み](#13-indexer-の取り込み) | チェーンに新しいブロックができる | Indexer の同期ワーカー |
| [14. L1 投稿と確定の確認](#14-l1-投稿と確定の確認) | op-batcher が L1 に投稿する | `optimism_syncStatus` |

## 1. 口座開設

- **きっかけ**　顧客がウォレット画面で口座開設フォームを送信する。画面は VASP の `POST /v1/customers` を呼ぶ。 [`apps/web/src/wallet.tsx:80`](../apps/web/src/wallet.tsx#L80)
- **エントリポイント**　[`services/vasp/src/http.ts:132`](../services/vasp/src/http.ts#L132) にある `POST /v1/customers` のハンドラ。

```text
POST /v1/customers              services/vasp/src/http.ts
└─ VaspStore.createCustomer     services/vasp/src/db/store.ts
```

1. ハンドラは氏名・生年月日・住所・メールアドレスの形式を検証し、[`services/vasp/src/db/store.ts:100`](../services/vasp/src/db/store.ts#L100) の `createCustomer` を呼ぶ。
2. `createCustomer` は顧客番号を採番し、VASP の DB に顧客を保存する。KYC の状態は `pending`（審査待ち）で始まる。同じメールアドレスが登録済みなら `CUSTOMER_EXISTS` を返す。

この時点では顧客のウォレットはなく、チェーンにも何も書かれていない。どちらもフロー 2 で作る。

## 2. KYC の承認とチェーンへの登録

- **きっかけ**　VASP 管理者が管理画面で顧客の KYC を承認する。画面は VASP の `POST /v1/admin/customers/:id/kyc/approve` を呼ぶ。 [`apps/web/src/management.tsx:238`](../apps/web/src/management.tsx#L238)
- **エントリポイント**　[`services/vasp/src/http.ts:211`](../services/vasp/src/http.ts#L211) にあるハンドラ。同じハンドラが登録（`register`）、停止（`suspend`）、再開（`reinstate`）を扱い、KYC の承認は `register` にあたる。

```text
POST /v1/admin/customers/:id/kyc/approve     services/vasp/src/http.ts
└─ customerService.mutate                     services/vasp/src/customers.ts
   ├─ VaspStore.prepareRegistry               services/vasp/src/db/store.ts
   │  ├─ create（顧客の鍵を生成）             services/vasp/src/wallet-vault.ts
   │  └─ registryChain.build                  services/vasp/src/chain.ts
   └─ processRequest                          services/vasp/src/customers.ts
      ├─ intents.forward ──HTTP──▶ Gateway → Sequencer（フロー 7）
      │     └─ EVM: LedgerForwarder.execute → KycRegistry.registerAccount
      ├─ intents.finality                     services/vasp/src/intents.ts
      └─ VaspStore.settleRegistry             services/vasp/src/db/store.ts
```

1. ハンドラは顧客 ID、操作名 `register`、`requestId` を [`services/vasp/src/customers.ts:55`](../services/vasp/src/customers.ts#L55) の `mutate` に渡す。`mutate` は登録簿への操作を 1 件ずつ順番に実行する。
2. `mutate` は [prepareRegistry](../services/vasp/src/db/store.ts#L226) を呼ぶ。同じ `requestId` の登録要求があれば再利用し、完了済みなら記録した結果を参照する。却下済みの顧客は登録できない。別の登録要求が処理中なら、他の顧客の要求でも `REGISTRY_OPERATION_PENDING` を返す。
3. 顧客にウォレットがなければ、`prepareRegistry` は [`services/vasp/src/wallet-vault.ts:17`](../services/vasp/src/wallet-vault.ts#L17) の `create` で顧客の鍵を生成し、アドレスと暗号化した秘密鍵を保存する。
4. 続いて `prepareRegistry` は、`mutate` から渡された署名用の関数を通じて [`services/vasp/src/chain.ts:54`](../services/vasp/src/chain.ts#L54) の `build` を呼ぶ。`build` は `KycRegistry.registerAccount(顧客アドレス, 種別, 有効期限)` を呼び出す取引を組み立て、VASP の管理者鍵で署名する。`prepareRegistry` は `requestId` と `prevChainHash` を含む署名済み依頼を登録要求として保存する。
5. `mutate` は登録要求を [`services/vasp/src/customers.ts:24`](../services/vasp/src/customers.ts#L24) の `processRequest` に渡す。`processRequest` は [intents.forward](../services/vasp/src/intents.ts#L239) で Gateway に依頼を送る（[フロー 7](#7-sequencer-の受付)）。
6. 取引がチェーンで実行されると、[`contracts/src/KycRegistry.sol:164`](../contracts/src/KycRegistry.sol#L164) の `registerAccount` が動く。送信者が有効な VASP の管理者で、その VASP に顧客口座の登録権限があることを確かめ、顧客アドレスの所属 VASP・種別・状態（`ACTIVE`）・有効期限を登録簿に書き込む。
7. `processRequest` は [intents.finality](../services/vasp/src/intents.ts#L327) でチェーンの実行結果を最長 6 秒待ち、[`services/vasp/src/db/store.ts:312`](../services/vasp/src/db/store.ts#L312) の `settleRegistry` に渡す。成功していれば顧客を `approved` に更新し、登録取引のハッシュとブロック位置を保存する。登録が拒否・除外された場合や実行に失敗した場合は `error` にする。
8. 結果を待ちきれなかった場合、ハンドラは `REGISTRY_PENDING` を返すが、登録要求は DB に残る。ワーカーである [`services/vasp/src/customers.ts:79`](../services/vasp/src/customers.ts#L79) の `poll` が定期的に残っている登録要求から `processRequest` をやり直す。

停止と再開では、登録簿の操作が成功したときに `wallets.suspended` を更新する。停止要求が `registry_requests` に残っている間も、[ensureAvailable](../services/vasp/src/db/pending.ts#L31) は新たな送金・交換を拒否する。

**テスト**　[kyc.integration.test.ts](../services/vasp/test/kyc.integration.test.ts#L23) は応答が途切れても同じ依頼 ID・署名・ウォレットで登録を再開できることを確かめる。

## 3. JPYLA と USDLA の発行

- **きっかけ**　VASP 管理画面の「発行と自己勘定」で発行通貨を選び、発行額を入力する。画面は demo-tools の `POST /v1/treasury/:vasp/issue` を呼ぶ。 [`apps/web/src/demo-treasury.tsx:41`](../apps/web/src/demo-treasury.tsx#L41)
- **エントリポイント**　[`services/demo-tools/src/index.ts:86`](../services/demo-tools/src/index.ts#L86) にあるハンドラ。

```text
POST /v1/treasury/:vasp/issue          services/demo-tools/src/index.ts
└─ treasuryService.issue               services/demo-tools/src/treasury.ts
   ├─ mintService.resume               services/demo-tools/src/mint.ts
   ├─ 未登録なら POST /internal/treasury → Gateway → KycRegistry.registerAccount
   ├─ 自己勘定の種別・所属・有効性を確認
   └─ mintService.submit               services/demo-tools/src/mint.ts
      ├─ mintChain.mint → mintChain.build
      └─ settle
         └─ rawSequencer.submit ──HTTP──▶ Sequencer POST /rpc（フロー 7）
               └─ EVM: LedgerToken.mint    contracts/src/LedgerToken.sol
```

1. ハンドラは VASP、通貨、金額、操作を識別する `requestId` を確かめ、[`services/demo-tools/src/treasury.ts:81`](../services/demo-tools/src/treasury.ts#L81) の `issue` を呼ぶ。`issue` は、[resume](../services/demo-tools/src/mint.ts#L256) で同じ ID の発行記録を探す。通貨・金額・宛先が一致すれば保存した取引の処理を再開し、異なれば `MINT_KEY_CONFLICT` を返す。
2. 自己勘定が未登録なら、`issue` は所属 VASP の [POST /internal/treasury](../services/vasp/src/treasury.ts#L35) に `action: "register"` を送る。VASP は管理者鍵で自己勘定の登録を依頼する。`issue` は登録簿で自己勘定の種別・所属・有効性を確認してから [mintService.submit](../services/demo-tools/src/mint.ts#L260) を呼ぶ。[mint](../services/demo-tools/src/mint.ts#L74) が `LedgerToken.mint(自己勘定, 金額)` の呼び出しを作り、[build](../services/demo-tools/src/mint.ts#L84) が発行体の鍵で署名する。
3. `submit` は署名済み取引とハッシュをデモ用 DB に保存し、[`services/demo-tools/src/mint.ts:191`](../services/demo-tools/src/mint.ts#L191) の `settle` を呼ぶ。`settle` は [`packages/shared/src/sequencer.ts:74`](../packages/shared/src/sequencer.ts#L74) の `submit` で Sequencer の `POST /rpc` に送り（フロー 7）、チェーンの実行結果に応じて記録を `confirmed` か `failed` に更新する。
4. チェーンでは [`contracts/src/LedgerToken.sol:56`](../contracts/src/LedgerToken.sol#L56) の `mint` が動く。呼び出せるのは発行権限を持つアドレスだけである。残高を増やす前に、[`contracts/src/LedgerToken.sol:134`](../contracts/src/LedgerToken.sol#L134) の `_update` が発行先の保有資格と凍結の有無を確かめる。

発行体が宛先を直接指定する [POST /v1/issuer/mint](../services/demo-tools/src/index.ts#L67) は [USDLA のみ](../services/demo-tools/src/treasury.ts#L211)を扱う。JPYLA は自己勘定へ発行してから顧客に振り替える。

発行体画面は demo-tools の `GET /v1/issuer/overview` に `token` で通貨を指定する。自己勘定への発行・顧客への入金・発行状況の取得では、通貨を省略すると JPYLA が使われる。ハンドラ（[`services/demo-tools/src/index.ts:60`](../services/demo-tools/src/index.ts#L60)）は [`services/demo-tools/src/treasury.ts:110`](../services/demo-tools/src/treasury.ts#L110) の `issuerOverview` を呼び、同じブロック時点の総供給量と各 VASP の自己勘定残高をチェーンから読んで、DB の発行履歴と合わせて返す。

## 4. 自己勘定から顧客への振替

- **きっかけ**　VASP 管理者が管理画面で顧客への入金額を入力する。画面は demo-tools の `POST /v1/treasury/:vasp/deposit` を呼ぶ。 [`apps/web/src/management.tsx:165`](../apps/web/src/management.tsx#L165)
- **エントリポイント**　[`services/demo-tools/src/index.ts:103`](../services/demo-tools/src/index.ts#L103) にあるハンドラ。

```text
POST /v1/treasury/:vasp/deposit        services/demo-tools/src/index.ts
└─ treasuryService.deposit             services/demo-tools/src/treasury.ts
   └─ POST /internal/treasury         services/vasp/src/treasury.ts
      └─ intents.forward → Gateway → Sequencer（フロー 7）
                  └─ EVM: LedgerForwarder.execute → LedgerToken.transfer
```

1. demo-tools の [deposit](../services/demo-tools/src/treasury.ts#L200) は VASP ごとに振替処理を直列化し、[send](../services/demo-tools/src/treasury.ts#L61) で `action: "deposit"` と `requestId`、振替先、金額を所属 VASP に送る。通貨が JPYLA のときは `token` を省略する。
2. VASP の [POST /internal/treasury](../services/vasp/src/treasury.ts#L35) はデモ用トークンと依頼内容を確認する。保存済みの依頼があれば再署名せずに結果を照会する。新規の依頼なら、振替先が自社の有効な顧客であることを確かめる。
3. VASP は指定された通貨の `transfer` に自己勘定の鍵で署名し、署名付き代理送信依頼を DB に保存する。
4. Gateway が事前実行し、成功した場合のみ外側の取引に署名する。
5. チェーンでは [`contracts/src/LedgerForwarder.sol:150`](../contracts/src/LedgerForwarder.sol#L150) の `execute` が [`contracts/src/LedgerForwarder.sol:115`](../contracts/src/LedgerForwarder.sol#L115) の `_advance` を呼ぶ。`_advance` は依頼の署名者（自己勘定）の資格と直前のハッシュを検証する。続いて `_call` が [TokenAmlChecker](../contracts/src/TokenAmlChecker.sol) で両口座を検査し、署名者の名義でトークンの `transfer` を呼ぶ。トークン側では [`contracts/src/LedgerToken.sol:134`](../contracts/src/LedgerToken.sol#L134) の `_update` が、一時停止・凍結・利用可能残高を確かめてから残高を移す。
6. VASP は最長 8 秒間、取引の確定を待つ。成功時は `confirmed` と取引ハッシュ、結果が不明なら `PENDING`（HTTP 503）を返す。

**テスト**　[`chain/scripts/e2e-local.ts`](../chain/scripts/e2e-local.ts) で両 VASP に発行し、同じキーで再送しても重複発行されないことを確かめる。[`chain/scripts/e2e-local.ts`](../chain/scripts/e2e-local.ts) で自己勘定から顧客に振り替え、両方の残高を照合する。

## 5. 送金

- **きっかけ**　顧客がウォレット画面で宛先・通貨・金額を入力して送金する。画面は VASP の `POST /v1/me/transfers` を呼ぶ。 [`apps/web/src/wallet.tsx:263`](../apps/web/src/wallet.tsx#L263)
- **エントリポイント**　2 つある。
  - 受付: [`services/vasp/src/http.ts:155`](../services/vasp/src/http.ts#L155) にある `POST /v1/me/transfers` のハンドラ。
  - 未完了の送金を進める処理: [`services/vasp/src/transfers.ts:384`](../services/vasp/src/transfers.ts#L384) にある送金ワーカーの `poll`。VASP の起動時に [`services/vasp/src/index.ts:134`](../services/vasp/src/index.ts#L134) で開始する。

送金の処理は HTTP ハンドラとワーカーの両方から [route](../services/vasp/src/transfers.ts#L176) に入る。ハンドラは送金を保存し、`created` なら応答前に一度 `route` を呼ぶ。承認が不要な送金では、この時点で Sequencer の受付証が返ることもある。

| 状態 | 意味 | 次に進める関数 |
| --- | --- | --- |
| `created` | 送金を保存済み。署名後に応答を待っている場合もある | `route` が宛先を確かめるか、保存済みの依頼を照会する |
| `tr_pending` | 受取側 VASP の承認待ち | `travelRuleService.advance` |
| `tr_approved` | 受取側 VASP が承認した | `route` がチェーンへの送信に進む |
| `submitted` | Sequencer が受け付けた | `resolveInclusion` |
| `confirmed`、`failed`、`tr_rejected`、`tr_expired` | 確定、失敗、承認拒否、承認期限切れ | 署名後の失敗では `invalidate` が必要になる |

```text
[HTTP] POST /v1/me/transfers                   services/vasp/src/http.ts
└─ transferService.create                       services/vasp/src/transfers.ts
   ├─ TransferStore.create                      services/vasp/src/db/transfers.ts
   └─ created なら route

[ワーカー] poll                                 services/vasp/src/transfers.ts
├─ sweep → track → 未完了の送金ごとに route → 必要なら invalidate
├─ swaps.sweep                                 services/vasp/src/swaps.ts
└─ travelRule.report                           services/vasp/src/travel-rules.ts

[共通] route
├─ created
│  ├─ transferChain.recipient                  services/vasp/src/transfer-chain.ts
│  └─ travelRuleService.begin                   services/vasp/src/travel-rules.ts
├─ tr_pending
│  └─ travelRuleService.advance ──HTTP──▶ 受取側 VASP POST /vasp/v1/travel-rule/transfers
│        └─ 受取側: travelRuleService.receive、手動承認なら decide
├─ created（承認が不要）または tr_approved
│  ├─ TransferStore.prepare → plan → sign → reserve
│  └─ sequencerRelay.forward → Gateway → Sequencer POST /rpc（フロー 7）
│        └─ EVM: LedgerForwarder.execute → LedgerToken.transfer
└─ submitted
   └─ resolveInclusion → confirm                services/vasp/src/transfers.ts
```

![VASP 間で交換する電文・署名付き承認と、チェーンに送る送金依頼](figures/travel-rule-data-flow.drawio.svg)

### 受付

1. ハンドラはログイン中の顧客を特定し、入力を検証して [`services/vasp/src/transfers.ts:403`](../services/vasp/src/transfers.ts#L403) の `create` を呼ぶ。
2. [TransferStore.create](../services/vasp/src/db/transfers.ts#L145) は顧客のウォレットをロックし、同じ依頼なら保存済みの送金を返す。新規の送金なら KYC、停止・キャンセルの有無、[処理中の操作](../services/vasp/src/db/transfers.ts#L83)を確認し、`created` で保存する。先行する送金が `submitted` なら、確定前でも次の送金を受け付ける。処理中の交換があれば受け付けない。

初回の処理後に `failed` で受付通番がなければ、ハンドラは応答の状態を `rejected` にして HTTP 422 を返す。DB 上は `failed` のままである。それ以外の送金レコードは HTTP 202 で返す。

### 宛先を確かめる

3. ワーカーの `poll` は [sweep](../services/vasp/src/transfers.ts#L349) で未完了の送金を一度に最大 50 件取り出し、順に `route` を呼ぶ。`submitted` なら手順 15 に進む。まだ `submitted` でなくても、署名済み依頼があれば作り直さず手順 13 に進む。
4. 署名の準備に入ると、`route` は [signer](../services/vasp/src/db/transfers.ts#L246) で顧客の鍵を復元する。`created` なら [`services/vasp/src/transfer-chain.ts:171`](../services/vasp/src/transfer-chain.ts#L171) の `parties` で、送金人が自社の顧客であることと、両口座の保有資格を確認する。資格がなければ送金を `failed` にする。
5. [parties](../services/vasp/src/transfer-chain.ts#L171) は同じブロックの登録簿から両口座の種別と所属を取得し、送付側 VASP が `needsTravelRule` を判定する。送り手と受け手がどちらも顧客で、所属 VASP が異なるときに承認が必要になる。承認が必要なのに受取人の氏名がなければ `BENEFICIARY_NAME_REQUIRED` で失敗する。承認が不要なら手順 11 に進む。

### トラベルルールの承認を得る（VASP をまたぐ送金のみ）

6. `route` は [`services/vasp/src/travel-rules.ts:400`](../services/vasp/src/travel-rules.ts#L400) の `begin` を呼ぶ。`begin` は送金人の氏名・生年月日・住所と受取人の氏名・アドレスを入れた電文を作り、依頼 ID・送金元・送金先・通貨・金額から [参照 ID](../services/vasp/src/travel-rule-model.ts) を計算する。[`services/vasp/src/db/travel-rules.ts:184`](../services/vasp/src/db/travel-rules.ts#L184) の `TravelRuleStore.begin` が電文を保存し、送金を `tr_pending` にする。
7. `tr_pending` の送金では [advance](../services/vasp/src/travel-rules.ts#L426) が[電文の送信と照会](../services/vasp/src/travel-rules.ts#L215)を行う。受取側から応答を得るまでは `POST /vasp/v1/travel-rule/transfers` で同じ電文を送る。受取側が `pending` を返した後は `GET /vasp/v1/travel-rule/transfers/:refId` で照会する。送付側はリクエストに、受取側は応答に HTTP 署名を付ける。
8. 受取側 VASP では、[`services/vasp/src/http.ts:347`](../services/vasp/src/http.ts#L347) のハンドラが HTTP 署名を検証し、[`services/vasp/src/travel-rules.ts:314`](../services/vasp/src/travel-rules.ts#L314) の `receive` を呼ぶ。`receive` は受取人が自社の承認済み顧客であることを確かめ、電文の氏名と登録氏名を照合して、[`services/vasp/src/db/travel-rules.ts:91`](../services/vasp/src/db/travel-rules.ts#L91) の `inbox` で保存する。氏名の一致・不一致は記録するが、それだけで承認の可否は決めない。
9. [TRAVEL_RULE_AUTO_APPROVE](../services/vasp/src/env.ts#L45) が有効なら `receive` が署名付き承認を作る。既定では管理者が判断する。承認すると、`POST /v1/admin/travel-rule/:refId/approve` のハンドラ（[`services/vasp/src/http.ts:396`](../services/vasp/src/http.ts#L396)）が [`services/vasp/src/travel-rules.ts:373`](../services/vasp/src/travel-rules.ts#L373) の `decide` を呼ぶ。`decide` は [`services/vasp/src/travel-rules.ts:89`](../services/vasp/src/travel-rules.ts#L89) の `proof` で「署名付き承認」を作る。これは参照 ID・当事者・通貨・金額・期限に、受取側 VASP のトラベルルール用の鍵で署名したものである。
10. 送付側の `advance` は、受取側から返された署名付き承認を [`services/vasp/src/travel-rules.ts:102`](../services/vasp/src/travel-rules.ts#L102) の `approved` で検証する。承認内容が電文と一致し、署名を登録簿の受取側 VASP の鍵で検証できれば、[`services/vasp/src/db/travel-rules.ts:231`](../services/vasp/src/db/travel-rules.ts#L231) の `TravelRuleStore.advance` が送金を `tr_approved` にする。受取側から拒否が返れば `tr_rejected`、送付側で期限切れを検知すれば `tr_expired` で終了する。

### チェーンに送る

11. `tr_approved` なら [approvalExpiry](../services/vasp/src/travel-rules.ts#L432) が依頼内容、受取側の署名鍵と承認期限を再確認する。`route` は受付ログの末尾の次の通番を、再開時の検索開始位置として取得する。
12. [TransferStore.prepare](../services/vasp/src/db/transfers.ts#L278) は、残高を取得する確定ブロックで両口座の資格、所属、承認の要否を再確認する。受取人の所属が変わっていれば署名しない。確定残高から凍結額と同じ通貨の[予約額](../services/vasp/src/db/pending.ts#L52)を引く。支払える場合は [plan](../services/vasp/src/transfer-chain.ts#L185) が `transfer` の呼び出しを作る。依頼の期限は 5 分後と承認期限のうち早い方にする。[sign](../services/vasp/src/transfer-chain.ts#L86) が顧客の鍵で署名し、[reserve](../services/vasp/src/db/pending.ts#L73) が支払額を予約する。署名済み依頼、検索開始位置、次の署名に使うハッシュは同じ DB トランザクションで保存する。
13. 新規の依頼は [sequencerRelay.forward](../services/vasp/src/sequencer-relay.ts#L93) から Gateway に送る（[フロー 7](#7-sequencer-の受付)）。再開時は [find](../services/vasp/src/sequencer-relay.ts#L124) で同じ呼び出しデータを持つ受付証を探し、なければ確定結果を調べてから再送する。受付証があれば `txHash` と `receiptSeq` を保存して `submitted` にする。応答が不明なら状態を変えずに次の処理を待つ。
14. チェーンでは [`contracts/src/LedgerForwarder.sol:150`](../contracts/src/LedgerForwarder.sol#L150) の `execute` が、署名者である顧客の資格と直前の取引連鎖ハッシュを確かめる。呼び出し先に登録された [TokenAmlChecker](../contracts/src/TokenAmlChecker.sol) が送金元・送金先の保有資格と遮断状態を検査し、合格した場合だけ顧客の名義でトークンを呼ぶ。[LedgerToken._update](../contracts/src/LedgerToken.sol#L134) が一時停止・凍結・利用可能残高を確かめて残高を移す。トラベルルールの承認署名は VASP が保管し、Gateway やチェーンには渡さない。

### 結果を確かめる

15. `route` は受付後、HTTP 応答を待たせずに [finality](../services/vasp/src/intents.ts#L327) で最長 6 秒待って再び `route` を呼ぶ。[resolveInclusion](../services/vasp/src/transfers.ts#L72) は [execution](../services/vasp/src/transfer-chain.ts#L259) で呼び出しデータ、`ChainHashUpdated` と `Transfer` の内容を照合する。実行が成功し、移転先・金額が一致してブロックの確定も確認できれば、[confirm](../services/vasp/src/transfers.ts#L90) が `confirmed` とブロック位置を記録する。取引ハッシュだけで判定できないときは [finalizedRequest](../services/vasp/src/transfer-chain.ts#L222) が署名者と `prevChainHash` から確定イベントを探す。
16. VASP をまたぐ送金では、送付側の [`services/vasp/src/travel-rules.ts:466`](../services/vasp/src/travel-rules.ts#L466) の `report` が、受取側 VASP に取引ハッシュを通知する。[受取側のハンドラ](../services/vasp/src/http.ts#L377) は [confirm](../services/vasp/src/travel-rules.ts#L363) で入金記録と確定イベントの両方を照合する。通常送金では `Transfer` と直後の `ChainHashUpdated` から参照 ID を再計算する。

### 受取側で入金を記録する

17. 受取側 VASP でも同じワーカーが動いている。`sweep` は最初に [`services/vasp/src/transfers.ts:272`](../services/vasp/src/transfers.ts#L272) の `track` を呼ぶ。`track` は新しいブロックごとに [`services/vasp/src/transfer-chain.ts:400`](../services/vasp/src/transfer-chain.ts#L400) の `events` で移転イベントを読み、[`services/vasp/src/db/transfers.ts:435`](../services/vasp/src/db/transfers.ts#L435) の `saveBlock` に渡す。`saveBlock` は宛先が自社顧客のイベントを入金として保存する。執行ブロックの時刻が承認期限を過ぎていれば、入金を承認電文に紐付けない。入金はフロー 9 の AML 検知の対象になる。
18. `track` は確定ブロックを順番に読む。保存済みの確定高を下回る応答やハッシュの不一致を検出した場合は、送金・入金の履歴を巻き戻さずにその回の取り込みを中断する。

異通貨送金では [events](../services/vasp/src/transfer-chain.ts#L400) が `Exchanged` と受取通貨の `Transfer` を照合する。第三者宛てなら、在庫を出した自己勘定ではなく支払人を入金の相手として記録し、両替指図のハッシュを参照 ID にする。Mock USDC は交換による受け取りだけを入金として扱う。

### 連続送金と失敗時のキャンセル

同じ顧客が続けて送金するとき、2 件目は 1 件目の実行後に見込まれるハッシュを `prevChainHash` に使う。確定後は [settle](../services/vasp/src/db/pending.ts#L100) が署名順に確定ハッシュを進め、予約を解放する。チェーンだけが先に進んだ場合、`reservation` は DB の照合が済むまで次の署名を待つ。確定残高から同じ支払いを二度引かないためである。

署名後に失敗した場合、VASP はすぐには予約を解放しない。未精算の署名がすべて失敗すると、[invalidate](../services/vasp/src/transfers.ts#L299) が [cancellation](../services/vasp/src/db/pending.ts#L153) で宛先ゼロ・ガス指定ゼロ・データなしの依頼に署名する。`LedgerForwarder.execute` は資産を動かさずにハッシュだけを進める。VASP は確定イベントと新しいハッシュを確認してから [finishCancellation](../services/vasp/src/db/pending.ts#L184) で予約を解放する。元の送金は `failed` のまま残る。

### 履歴を表示する

[ウォレット](../apps/web/src/wallet.tsx#L177) は [GET /v1/me/requests/:id](../services/vasp/src/http.ts#L260) を `requestId` で照会する。送金と交換のどちらも、通常の JSON 応答と、変更時に状態を送る `text/event-stream`（SSE）に対応する。送金 ID で 1 件を読む場合は [GET /v1/me/transfers/:id](../services/vasp/src/http.ts#L181) を使う。

管理画面は VASP の `GET /v1/admin/transfers` を呼ぶ。ハンドラ（[`services/vasp/src/http.ts:193`](../services/vasp/src/http.ts#L193)）は [`services/vasp/src/transfers.ts:423`](../services/vasp/src/transfers.ts#L423) の `history` を呼び、`history` は [`services/vasp/src/db/transfers.ts:216`](../services/vasp/src/db/transfers.ts#L216) の `TransferStore.history` で自社の DB から送金と入金の明細を読む。

**テスト**　[`chain/scripts/e2e-local.ts`](../chain/scripts/e2e-local.ts) の `status` で送金の状態を追い、承認後に残高と監査を確認する。履歴のページ送りと確定済みの登録情報との不一致の検出は [`services/vasp/test/transfers.integration.test.ts:15`](../services/vasp/test/transfers.integration.test.ts#L15) を参照。[連続送金のテスト](../services/vasp/test/continuous-transfers.integration.test.ts#L21) は通貨別の予約と二重署名の防止を、[Local OP E2E](../chain/scripts/e2e-local.ts) は Gateway の拒否後にキャンセルして送金を再開できることを確かめる。

<a id="6-jpyla-と-usdla-の交換"></a>

## 6. 両替と異通貨送金

- **きっかけ**　顧客が[ウォレット](../apps/web/src/wallet.tsx#L362)で両替事業者と通貨を選び、見積もりを取って[交換を依頼する](../apps/web/src/wallet.tsx#L389)。本人宛ての両替と第三者宛ての異通貨送金は同じ API を使う。対象は JPYLA、USDLA、Mock USDC（`mockUsdc`）の 3 通貨である。通常の送金 API で指定できるのは JPYLA と USDLA だけである。
- **エントリポイント**　VASP の [POST /v1/me/swaps/quote](../services/vasp/src/http.ts#L228)、[POST /v1/me/swaps](../services/vasp/src/http.ts#L245) と、送金ワーカーから呼ぶ [swapService.sweep](../services/vasp/src/swaps.ts#L205)。

```text
[管理者] POST /v1/admin/swaps/settings → configure → signBatch → Gateway
[顧客]   POST /v1/me/swaps/quote → acquire → ExchangeRegistry.quote → SwapStore.quote
         POST /v1/me/swaps → submit → SwapStore.submit

[ワーカー] transfers.poll → swaps.sweep → process   services/vasp/src/swaps.ts
├─ 必要なら travelRule.exchangeApprovalExpiry
├─ SwapStore.prepare → swapChain.funding → plan
├─ sequencerRelay.forward → Gateway → Sequencer（フロー 7）
│  └─ EVM: LedgerForwarder → ExchangeExecutor.exchange / exchangeTransfer
└─ settle → swapChain.receipt → confirm
```

### 交換条件の登録と見積もり

1. 両替事業者が[管理画面](../apps/web/src/swap-history.tsx#L131)から [POST /v1/admin/swaps/settings](../services/vasp/src/http.ts#L336) を呼ぶ。[configure](../services/vasp/src/quotes.ts#L98) は 3 通貨の在庫に対する `approve` と [ExchangeRegistry.setTerms](../contracts/src/ExchangeRegistry.sol#L55) を自己勘定の鍵でまとめて署名する。交換条件は方向別に 6 組あり、有効期間は 24 時間。登録時には両替権限、自己勘定の資格、[通貨の組み合わせ](../contracts/src/ContractRegistry.sol#L49)を確認する。
2. [acquire](../services/vasp/src/quotes.ts#L170) は同じ確定ブロックの交換条件と受取人の資格を調べる。`vaspId` を省略すると自社の条件を使い、`recipient` を省略すると本人宛てになる。他社の顧客宛てなら受取人の氏名も必要になる。
3. [ExchangeRegistry.quote](../contracts/src/ExchangeRegistry.sol#L78) は、支払額（`sellAmount`）を固定すると受取額を切り捨て、受取額（`buyAmount`）を固定すると支払額を切り上げる。[SwapStore.quote](../services/vasp/src/db/swaps.ts#L46) は見積もりを `quoted` で保存する。期限は最長 10 分で、交換条件の有効期限を超えない。
4. [SwapStore.submit](../services/vasp/src/db/swaps.ts#L94) は見積もりの期限と同じ顧客の未完了の送金・交換を確認し、`quoteId` に `requestId` を対応付ける。送金と違い、交換はこの時点で `submitted` になる。まだ署名も Sequencer の受付も済んでいない場合がある。`receiptSeq` に通番が入っていれば、VASP は受付証を確認済みである。

### 署名と約定

5. [process](../services/vasp/src/swaps.ts#L104) は支払人と受取人の所属 VASP が異なる場合に [exchangeApprovalExpiry](../services/vasp/src/travel-rules.ts#L256) で受取側の承認を得る。両替指図から再計算したハッシュを、見積時に保存したハッシュと承認電文の参照 ID の両方に照らして確認する。両替事業者の個別承認は求めない。
6. [funding](../services/vasp/src/swap-chain.ts#L41) で両口座の資格、所属と支払人の利用可能残高を確認し、[plan](../services/vasp/src/swap-chain.ts#L71) が支払通貨に応じて署名済み依頼を作る。JPYLA・USDLA は支払上限までの `approve`、交換、`approve(0)` を [executeAll](../contracts/src/LedgerForwarder.sol#L164) で一括実行する。Mock USDC の場合は、両替指図のハッシュを nonce とする `ReceiveWithAuthorization` の署名を交換の呼び出しに添える。
7. [ExchangeAmlChecker](../contracts/src/ExchangeAmlChecker.sol) が支払人・在庫口座・受取人の保有資格と遮断状態を検査する。本人宛ての [exchange](../contracts/src/ExchangeExecutor.sol#L72) と第三者宛ての [exchangeTransfer](../contracts/src/ExchangeExecutor.sol#L77) は、どちらも [_execute](../contracts/src/ExchangeExecutor.sol#L86) で現在の条件から金額を再計算する。支払上限または最低受取額を満たすことを確かめる。異なる VASP の顧客間では、受取額が指図と一致することも確認する。その後、支払通貨を自己勘定へ、受取通貨を受取人へ移す。片方でも失敗すると在庫や承認枠の変更も含めて全体が巻き戻る。
8. [settle](../services/vasp/src/swaps.ts#L26) は [swapChain.receipt](../services/vasp/src/swap-chain.ts#L137) で提出した呼び出しデータと `ChainHashUpdated`、`Exchanged` を照合する。確定後、実際の支払額と受取額を `settledIn`、`settledOut` に保存する。

**テスト**　[コントラクトテスト](../contracts/test/ExchangeExecutor.t.sol)で丸め、権限、承認の再利用と失敗時の巻き戻しを、[E2E](../e2e/swaps.ts)でレート変更、他社を指定した異通貨送金と外部通貨の両替を確認する。

## 7. Sequencer の受付

- **きっかけ**　発行体や Safe の操作を担うサービスが直接送信するか、VASP の依頼を受けた Gateway が代理送信する。
- **エントリポイント**　[`chain/execution/rpc.ts`](../chain/execution/rpc.ts) の `rpcServer`。単独の要求は [`chain/execution/rpc.ts`](../chain/execution/rpc.ts) の `dispatch` に入る。

```text
[代理送信] intents.forward → append → resolve → deliver    services/vasp/src/intents.ts
└─ POST /v1/relays → processRelay                         services/gateway/src/index.ts
   ├─ ledgera_ackIntent → changeIntent → appendEvent
   └─ withPayer → recover → eth_call(pending)
      ├─ 成功: 署名・保存 → submit → ledgera_submitIntent → changeIntent → admit
      └─ Revert: ledgera_rejectIntent → changeIntent → appendEvent

[直接送信] ledgera_sendRawTransaction → dispatch → node.batch → admit

[共通] admit                                             chain/execution/sequencer.ts
├─ validate → admissionError → op-reth
├─ signReceipt → hashReceiptEntry                        packages/shared/src/receipt.ts
├─ Journal.append → PostgreSQL                           chain/execution/journal.ts
└─ 受付を索引に登録 → RPC で応答
```

### Gateway が依頼を受け取る

1. VASP の [append](../services/vasp/src/intents.ts#L94) は署名済みの呼び出しデータのハッシュ、依頼 ID、署名者、期限、VASP ID をまとめて VASP の鍵で署名し、`intents` に保存する。[deliver](../services/vasp/src/intents.ts#L129) が依頼を Gateway に送る。
2. Gateway の [processRelay](../services/gateway/src/index.ts#L203) は VASP の署名を確認し、[validateCalls](../packages/shared/src/intent.ts#L262) で依頼の署名者・宛先・操作・ガス上限を検査する。初回は `ledgera_ackIntent` で受領を記録する。この `ack` は取引の受付証ではなく、まだ通番はない。
3. 最新 L2 ブロックの時刻が依頼の期限を過ぎていれば、`ledgera_expireIntent` で期限切れを記録する。それ以外は署名者の所属 VASP を確認し、[reserve](../services/gateway/src/index.ts#L187) で VASP ごとの日次件数枠と費用枠を確保する。枠を確保できない場合は未処理のまま HTTP 202 を返す。
4. [withPayer](../services/gateway/src/index.ts) は共通口座からの送信を直列化する。先行取引が L2 に未取り込みなら `eth_call(pending)` は保留となる。拒否の証拠には確定ブロックのハッシュを使う。
5. 事前実行で Revert し、最新 L2 ブロックでの再実行でも Revert データが一致すれば、Gateway は拒否理由に署名して `ledgera_rejectIntent` で拒否を記録する。事前実行が成功すれば共通口座の `pending` nonce を使って外側の取引に署名し、DB に保存してから [submit](../services/gateway/src/index.ts#L157) で `ledgera_submitIntent` を呼ぶ。

### Sequencer が通番を割り当てる

1. `dispatch` は書き込み権を確かめる。直接送信の `node.batch` と代理送信の [changeIntent](../chain/execution/sequencer.ts) は、どちらも [ordered](../chain/execution/sequencer.ts) でL2 への送信や同期と直列化する。代理送信では [IntentBook.check](../packages/shared/src/intent-book.ts#L40) が依頼と外側の取引を照合する。さらに L2 の最新状態で署名者の `prevChainHash`、所属・種別・状態を確認してから `admit` に進む。
2. [`chain/execution/sequencer.ts`](../chain/execution/sequencer.ts) の `admit` は入力ごとに [`chain/execution/sequencer.ts`](../chain/execution/sequencer.ts) の `validate` を呼ぶ。署名から外側の送信者を復元し、チェーン ID、重複、許可リスト、ガス、nonce を検査する。先に受け付けた未処理分のガス代上限と送金額も予約する。直接送信では、Gateway の共通口座からの取引と Forwarder 宛ての取引を `INTENT_REQUIRED` で拒否する。
3. [admissionError](../chain/execution/op.ts) が L2 での送信者の資格、nonce、L1 手数料を含む必要資金などを確認する。
4. `admit` は直前のハッシュと次の通番を使い、[`packages/shared/src/receipt.ts:57`](../packages/shared/src/receipt.ts#L57) の `signReceipt` で署名する。[`packages/shared/src/receipt.ts:49`](../packages/shared/src/receipt.ts#L49) の `hashReceiptEntry` が次の受付の `prevHash` を決める。最初の値は [`packages/shared/src/receipt.ts:40`](../packages/shared/src/receipt.ts#L40) の `receiptGenesisHash` から得る。
5. [Journal.append](../chain/execution/journal.ts) が `admission.journal` に受付記録を追記する。代理送信では `accepted` の監査記録と取引の受付を同じレコードに入れる。追記後に `admit` が索引を更新する。`eth_sendRawTransaction` は取引ハッシュだけを、`ledgera_sendRawTransaction` は取引ハッシュに加えて [proof](../chain/execution/rpc.ts) が作る受付証を返す。`ledgera_submitIntent` は通番と取引ハッシュを含む依頼の状態を返す。

### 代理送信の結果を照合する

Gateway の事前実行で拒否した `rejected` と、Sequencer が提出された取引を受け付けなかった `denied` は異なる。前者は依頼の最終結果だが、後者ではまだ依頼は完了しない。Gateway は拒否された取引ハッシュを確認してから保存した送信内容と nonce をクリアし、再提出できるようにする。

VASP の `deliver` は応答が不明なら `ledgera_getIntent` で結果を照会する。受付済みなら `ledgera_getReceipt` で受付証を取得し、署名・取引ハッシュ・通番・呼び出しデータを検証して `intent_results` に保存する。結果が得られない場合は [poll](../services/vasp/src/intents.ts#L280) が保存済みの依頼を再送する。Gateway の [reconcile](../services/gateway/src/index.ts#L337) は確定後に実際のガス代を記録する。

**テスト**　[代理送信のテスト](../chain/scripts/check-relay.ts) は署名と依頼内容を検査する。

## 8. ブロックの実行と確定

1. [受付ノード](../chain/execution/node.ts) は [OP アダプター](../chain/execution/op.ts) の `pump` を呼んで未処理の取引を op-reth に送る。正規チェーン上での取り込みを確認してから次の取引を受け付ける。
2. op-node と op-reth が生成したブロックはまず Unsafe となる。op-batcher が L1 に投稿したデータから導出された後、L1 の確定に伴って Finalized になる。
3. [受付 RPC](../chain/execution/rpc.ts) は `ledgera_waitForSettlement` では `latest`、`ledgera_waitForFinality` では `finalized` を `op.wait` に渡す。正規チェーン上のレシートと指定した高さを照合し、時間内に確定しなければ `null` を返す。

**テスト**　[OP の結合テスト](../chain/scripts/test-op.ts) は再編成時の再送と確定待ちを検証する。

## 9. AML アラートと口座遮断

- **きっかけ**　3 段階ある。VASP が顧客への入金を検知する。VASP 管理者がアラートを見て遮断を申請する。コンソーシアムの構成員 3 人のうち 2 人が承認し、実行する。
- **エントリポイント**　段階ごとに 1 つある。
  - 検知: [`services/vasp/src/alerts.ts:259`](../services/vasp/src/alerts.ts#L259) にある AML ワーカーの `poll`。VASP の起動時に [`services/vasp/src/index.ts:135`](../services/vasp/src/index.ts#L135) で開始する。
  - 申請: [`services/vasp/src/http.ts:410`](../services/vasp/src/http.ts#L410) にある `POST /v1/admin/alerts/:id/request-freeze` のハンドラ。画面側は [`apps/web/src/management.tsx:648`](../apps/web/src/management.tsx#L648)。
  - 承認と実行: [`services/consortium/src/http.ts:96`](../services/consortium/src/http.ts#L96) にある `POST /v1/proposals/:id/approve` と `/execute` のハンドラ。画面側は [`apps/web/src/management.tsx:829`](../apps/web/src/management.tsx#L829)。

```text
[ワーカー] alertService.poll → evaluate          services/vasp/src/alerts.ts
└─ amlFindings                                    services/vasp/src/aml-rules.ts

[HTTP] POST /v1/admin/alerts/:id/request-freeze   services/vasp/src/http.ts
└─ alertService.freeze → synchronize → connect    services/vasp/src/alerts.ts
   └─ ──HTTP──▶ コンソーシアム POST /v1/proposals services/consortium/src/http.ts
         └─ consortiumService.create              services/consortium/src/service.ts
            ├─ proposalCall                       services/consortium/src/proposals.ts
            └─ identify                           services/consortium/src/safe.ts

[HTTP] POST /v1/proposals/:id/approve、/execute   services/consortium/src/http.ts
└─ consortiumService.approve / execute → mutate   services/consortium/src/service.ts
   ├─ approve / execute（Safe の取引に署名）      services/consortium/src/safe.ts
   └─ deliver → reconcile
      └─ rawSequencer.submit ──HTTP──▶ Sequencer POST /rpc（フロー 7）
            └─ EVM: ConsortiumSafe → Blocklist.blockAccount
```

### 入金を検知する

1. `poll` は 5 秒おきに [`services/vasp/src/alerts.ts:199`](../services/vasp/src/alerts.ts#L199) の `evaluate` を呼ぶ。`evaluate` は、フロー 5 の手順 17 で保存した入金のうち未評価のものを取り出す。
2. `evaluate` は入金ごとに [`services/vasp/src/aml-rules.ts:31`](../services/vasp/src/aml-rules.ts#L31) の `amlFindings` を呼ぶ。送り手が顧客のとき、金額がしきい値以上なら `LARGE_AMOUNT`、受取人の氏名が監視リストにあれば `WATCHLIST` と判定する。該当した入金はアラートとして保存し、管理画面に表示する。異通貨送金では、フロー 5 で入金の相手として記録した支払人の種別を使う。Mock USDC のしきい値には [USDLA と同じ設定](../services/vasp/src/index.ts#L123)を使う。

### VASP が遮断を申請する

3. 申請のハンドラは [`services/vasp/src/alerts.ts:254`](../services/vasp/src/alerts.ts#L254) の `freeze` を呼ぶ。`freeze` は申請の理由 ID をアラートに記録し、[`services/vasp/src/alerts.ts:170`](../services/vasp/src/alerts.ts#L170) の `synchronize` を経て [`services/vasp/src/alerts.ts:123`](../services/vasp/src/alerts.ts#L123) の `connect` を呼ぶ。
4. `connect` は、同じ申請がコンソーシアムに登録済みでないことを確かめ、コンソーシアムの `POST /v1/proposals` に `BLOCK_ACCOUNT`（口座の遮断）を申請する。リクエストには VASP の鍵で HTTP 署名を付ける。
5. コンソーシアムでは、[`services/consortium/src/http.ts:48`](../services/consortium/src/http.ts#L48) のハンドラが HTTP 署名を検証し、[`services/consortium/src/service.ts:396`](../services/consortium/src/service.ts#L396) の `create` を呼ぶ。`create` は [`services/consortium/src/proposals.ts:93`](../services/consortium/src/proposals.ts#L93) の `proposalCall` で `Blocklist.blockAccount(アドレス, 理由 ID)` の呼び出しデータを作る。[`services/consortium/src/safe.ts:209`](../services/consortium/src/safe.ts#L209) の `identify` が、この呼び出しを `ConsortiumSafe` から実行するときの取引ハッシュを求める。`create` は申請を DB に保存する。VASP は、返ってきた申請 ID をアラートに記録する。

### 構成員が承認し、実行する

6. 承認と実行は別々の HTTP リクエストである。ハンドラは [`services/consortium/src/service.ts:427`](../services/consortium/src/service.ts#L427) の `approve` か [`services/consortium/src/service.ts:429`](../services/consortium/src/service.ts#L429) の `execute` を呼び、どちらも [`services/consortium/src/service.ts:239`](../services/consortium/src/service.ts#L239) の `mutate` に進む。
7. 承認のとき、`mutate` は [`services/consortium/src/safe.ts:391`](../services/consortium/src/safe.ts#L391) の `approve` を呼ぶ。`approve` は、Safe の `approveHash` を呼ぶ取引に構成員の鍵で署名する。実行のとき、`mutate` は必要な人数（3 人中 2 人）の承認がチェーンに記録されていることを確かめ、[`services/consortium/src/safe.ts:398`](../services/consortium/src/safe.ts#L398) の `execute` を呼ぶ。`execute` は、Safe の `execTransaction` を呼ぶ取引に署名する。
8. `mutate` は署名済み取引を DB に保存し、[`services/consortium/src/service.ts:229`](../services/consortium/src/service.ts#L229) の `deliver` を呼ぶ。`deliver` は [`services/consortium/src/service.ts:169`](../services/consortium/src/service.ts#L169) の `reconcile` に進み、[`packages/shared/src/sequencer.ts:74`](../packages/shared/src/sequencer.ts#L74) の `submit` で Sequencer の `POST /rpc` に送る（フロー 7）。結果を待ちきれなかった操作は、ワーカーである [`services/consortium/src/service.ts:452`](../services/consortium/src/service.ts#L452) の `poll` がやり直す。
9. Safe が [Blocklist.blockAccount](../contracts/src/Blocklist.sol#L22) を呼ぶと、対象のアドレスがブロックリストに入り、`BlocklistUpdated` が記録される。遮断と解除はコンソーシアムの Safe だけが実行できる。どちらも KYC 登録簿の状態や有効期限は変えない。
10. VASP の AML ワーカーは [`services/vasp/src/alerts.ts:231`](../services/vasp/src/alerts.ts#L231) の `scanProposals` で申請の状態を照会する。申請が実行済みで、`Blocklist.isBlocked` が真なら、アラートを `frozen` にする。

### 遮断した口座の取引が拒否される箇所

受付・実行時に検査する外側の送信者と、実際に資産を移す顧客は異なる。顧客の送金では Gateway が外側の送信者になる。

| 箇所 | 検査する関数 | 検査の対象 |
| --- | --- | --- |
| 代理送信の受付 | [changeIntent](../chain/execution/sequencer.ts) が L2 の最新状態を確認する。通常の送金で `KycRegistry.getMembership` が署名者を無効または遮断中と判定すれば `SENDER_NOT_ALLOWED` で提出を拒否する | 署名者の所属・種別・状態。自己勘定からの振替では宛先も検査する |
| Sequencer の受付 | [`chain/execution/sequencer.ts`](../chain/execution/sequencer.ts) の `validate`。`SENDER_NOT_ALLOWED` を返す | 外側の取引の送信者 |
| L2 への送信 | フォーク版 op-reth が登録状態を検査する。拒否された場合は後続の受付を止める | 外側の取引の送信者 |
| 代理送信の実行 | [`contracts/src/LedgerForwarder.sol:115`](../contracts/src/LedgerForwarder.sol#L115) の `_advance`。`SignerNotAllowed` で失敗する | 依頼に署名した顧客 |
| 代理送金・両替 | [TokenAmlChecker](../contracts/src/TokenAmlChecker.sol) または [ExchangeAmlChecker](../contracts/src/ExchangeAmlChecker.sol) が拒否すると `AmlCheckFailed` で失敗する | 送り手と受け手。両替では在庫口座も検査する |
| トークンの直接送金 | [LedgerToken._update](../contracts/src/LedgerToken.sol#L134)。[`contracts/src/KycRegistry.sol:236`](../contracts/src/KycRegistry.sol#L236) の `isHolder` を読み、`AccountNotEligible` で失敗する | 送り手と受け手 |

例外は[資産を動かさないキャンセル](../contracts/src/LedgerForwarder.sol#L95)である。宛先がゼロでガス指定もデータもなければ、登録済みの署名者は遮断後もハッシュを進められる。未登録のアドレスは使えない。

**テスト**　[`services/vasp/test/aml-rules.test.ts:4`](../services/vasp/test/aml-rules.test.ts#L4) は顧客からの入金に対するアラートの判定を、[`contracts/test/KycRegistry.t.sol:333`](../contracts/test/KycRegistry.t.sol#L333) は遮断された管理者による登録の拒否を確かめる。

## 10. 受付順の監査

監査サービスは、取引の受付順と、代理送信依頼に対する Gateway の処理を別々に検査する。画面からの再検査は受付順の監査だけを対象にする。

### 受付証とブロックを照合する

- **きっかけ**　監査サービスが一定間隔で自動的に検査する。監査者が画面で再検査を指示することもできる。 [`apps/web/src/auditor.tsx:149`](../apps/web/src/auditor.tsx#L149)
- **エントリポイント**　2 つある。どちらも同じ `run` を呼ぶ。
  - 定期検査: [`services/auditor/src/run.ts:350`](../services/auditor/src/run.ts#L350) にあるワーカーの `poll`。起動時に [`services/auditor/src/index.ts:33`](../services/auditor/src/index.ts#L33) で開始する。
  - 再検査: [`services/auditor/src/http.ts:56`](../services/auditor/src/http.ts#L56) にある `POST /v1/fifo/run` のハンドラ。

```text
[ワーカー] poll ─────────────┐
[HTTP] POST /v1/fifo/run ────┴─ run → inspect    services/auditor/src/run.ts
   ├─ blocks（チェーンのブロックを読む）              services/auditor/src/sources.ts
   ├─ scanReceipts ──HTTP──▶ Sequencer GET /v1/log/head、GET /v1/log
   ├─ audit                                       services/auditor/src/checks.ts
   │  ├─ checkReceipt
   │  ├─ orderViolation
   │  └─ checkInclusion
   └─ AuditStore.persist                          services/auditor/src/db/store.ts
```

[監査対象とコミット期限](op-stack.md#受付順と監査の範囲)

1. [`services/auditor/src/run.ts:332`](../services/auditor/src/run.ts#L332) の `run` は、[`services/auditor/src/run.ts:211`](../services/auditor/src/run.ts#L211) の `inspect` を起動する。定期検査は前回の続きから、再検査は最初から調べる。
2. [blocks](../services/auditor/src/sources.ts) が確定ブロック内の取引位置と `ReceiptLog` の `Committed` イベントを取得する。`scanReceipts` は受付サービスの `GET /v1/log/head` と `GET /v1/log` から受付証を集める。
3. `inspect` は両方を [`services/auditor/src/checks.ts:315`](../services/auditor/src/checks.ts#L315) の `audit` に渡す。`audit` は次の検査をして、違反を一覧にする。

   | 検査 | 関数 | 見つける違反 |
   | --- | --- | --- |
   | 受付証の署名と連鎖 | [`services/auditor/src/checks.ts:130`](../services/auditor/src/checks.ts#L130) の `checkReceipt` | 署名者が Genesis の `receiptSigner` と異なる、通番が飛んでいる、直前のハッシュとつながらない |
   | 取り込み順 | [`services/auditor/src/checks.ts:109`](../services/auditor/src/checks.ts#L109) の `orderViolation` | 通番が後の取引が、先の取引より前の位置に取り込まれている |
   | 取り込み状況 | [`services/auditor/src/checks.ts:222`](../services/auditor/src/checks.ts#L222) の `checkInclusion` | 期限までに取り込まれず、送信者の資格喪失や残高不足といった理由も確認できない |
   | 受付証の有無 | `audit` の本体 | チェーンのブロックにあるのに受付証がない取引 |
   | チェーンのコミット | `audit` の本体 | `ReceiptLog` の通番範囲やハッシュが受付ログと一致しない、記録が期限に間に合わない |

4. `inspect` は結果を [`services/auditor/src/db/store.ts:111`](../services/auditor/src/db/store.ts#L111) の `AuditStore.persist` に渡す。監査 DB には受付証と取り込み位置、違反の証拠、どこまで監査したかが残る。
5. 監査画面は `GET /v1/fifo/violations` を呼ぶ。ハンドラ（[`services/auditor/src/http.ts:44`](../services/auditor/src/http.ts#L44)）は [`services/auditor/src/db/store.ts:336`](../services/auditor/src/db/store.ts#L336) の `listViolations` で記録済みの違反を返す。

**テスト**　[監査の検査テスト](../services/auditor/test/checks.test.ts) で署名・通番・ハッシュ・順序の不整合を検出する。

### 代理送信依頼と受付証を照合する

[監査サービスの起動時](../services/auditor/src/index.ts#L47)に [auditIntents](../services/auditor/src/intents.ts#L24) が別のループを開始する。受付証だけでは、Gateway が依頼を受け取った後に取引を提出したかどうかは分からない。

1. [networkLog](../services/auditor/src/intents.ts) が `ledgera_getIntentLog` で依頼ログと署名付きチェックポイントを取得する。署名と受付件数を検査し、対象ブロックが正規チェーン上で確定していることを確認する。
2. `admitted` までの受付証から Gateway の生取引を集める。[IntentBook.replay](../packages/shared/src/intent-book.ts#L103) で依頼ログを再生し、`accepted` と受付証が通番で一対一に対応することを確かめる。
3. [local](../services/auditor/src/intents.ts#L157) が各 VASP の [GET /vasp/v1/audit/intents](../services/vasp/src/intents.ts#L305) から署名付き依頼を読み、再生した記録と突き合わせる。未解決の依頼は未受領（`NOT_ACKNOWLEDGED`）、未提出（`NOT_SUBMITTED`）、提出拒否（`DENIED`）に分け、監査側で検知してからの期限超過を `overdue` で示す。

[GET /v1/intents/summary](../services/auditor/src/intents.ts#L38) で直近の結果を確認できる。[Local OP E2E](../chain/scripts/e2e-local.ts) は両 VASP の検査結果が `verified` になるまで待つ。

## 11. アドレスの追跡と氏名の開示請求

- **きっかけ**　監査者が監査画面でアドレスを調べ、必要なら所属 VASP に氏名の開示を請求する。VASP 管理者が請求を承認すると、監査者に氏名が見える。 [`apps/web/src/auditor.tsx:300`](../apps/web/src/auditor.tsx#L300) · [`apps/web/src/auditor.tsx:313`](../apps/web/src/auditor.tsx#L313) · [`apps/web/src/management.tsx:709`](../apps/web/src/management.tsx#L709)
- **エントリポイント**　操作ごとに 1 つある。
  - 追跡: [`services/auditor/src/trace.ts:187`](../services/auditor/src/trace.ts#L187) にある監査の `GET /v1/trace/:address` のハンドラ。
  - 開示の請求: [`services/auditor/src/trace.ts:226`](../services/auditor/src/trace.ts#L226) にある監査の `POST /v1/disclosures` のハンドラ。
  - VASP の承認: [`services/vasp/src/disclosures.ts:189`](../services/vasp/src/disclosures.ts#L189) にある VASP の `POST /v1/admin/disclosure-requests/:id/approve` のハンドラ。
  - 結果の照会: [`services/auditor/src/trace.ts:263`](../services/auditor/src/trace.ts#L263) にある監査の `GET /v1/disclosures/:id` のハンドラ。

```text
[HTTP] GET /v1/trace/:address                     services/auditor/src/trace.ts
└─ readRegistry ──HTTP──▶ Indexer（登録情報、残高、移転履歴）

[HTTP] POST /v1/disclosures                       services/auditor/src/trace.ts
├─ readRegistry、target（所属 VASP を特定）
└─ ──HTTP──▶ VASP POST /vasp/v1/disclosure-requests   services/vasp/src/disclosures.ts
      └─ disclosureStore.create

[HTTP] POST /v1/admin/disclosure-requests/:id/approve services/vasp/src/disclosures.ts
└─ disclosureStore.decide

[HTTP] GET /v1/disclosures/:id                    services/auditor/src/trace.ts
└─ ──HTTP──▶ VASP GET /vasp/v1/disclosure-requests/:id
      └─ disclosureStore.get
```

1. 追跡のハンドラは [`services/auditor/src/trace.ts:158`](../services/auditor/src/trace.ts#L158) の `readRegistry` で、Indexer からアドレスの登録情報（所属 VASP、登録状態、登録の変更履歴、遮断の有無）を取得する。同じアドレスの残高と移転履歴も Indexer から取得して返す。ここまでの情報に氏名は含まれない。
2. 開示請求のハンドラは監査者の管理者トークンを確かめる。`readRegistry` でアドレスの所属 VASP を調べ、[`services/auditor/src/trace.ts:162`](../services/auditor/src/trace.ts#L162) の `target` でその VASP の接続先を決める。`target` は、登録簿に載っている VASP の接続先と監査サービスの設定が一致することも確かめる。
3. ハンドラは VASP の `POST /vasp/v1/disclosure-requests` を呼ぶ。VASP 側のハンドラ（[`services/vasp/src/disclosures.ts:164`](../services/vasp/src/disclosures.ts#L164)）は [`services/vasp/src/disclosures.ts:81`](../services/vasp/src/disclosures.ts#L81) の `create` で請求を保存し、請求 ID を返す。監査側は自身の請求 ID を発行し、VASP 側の請求 ID と対応付けて DB に記録する。
4. VASP 管理者が管理画面で承認すると、承認のハンドラが [`services/vasp/src/disclosures.ts:113`](../services/vasp/src/disclosures.ts#L113) の `decide` を呼ぶ。`decide` はアドレスから顧客を検索し、その時点の氏名と顧客 ID を請求レコードに保存する。
5. 監査画面が結果を照会すると、照会のハンドラは VASP の `GET /vasp/v1/disclosure-requests/:id` を呼び直す。VASP 側のハンドラ（[`services/vasp/src/disclosures.ts:173`](../services/vasp/src/disclosures.ts#L173)）は [`services/vasp/src/disclosures.ts:93`](../services/vasp/src/disclosures.ts#L93) の `get` で請求を読む。承認済みなら、監査サービスは受け取った氏名を画面に返す。監査 DB に書き戻すのは請求の状態だけで、氏名は保存しない。

**テスト**　[`chain/scripts/e2e-local.ts`](../chain/scripts/e2e-local.ts) でアドレスから送金を検索し、氏名が開示されていないことを確認する。[`chain/scripts/e2e-local.ts`](../chain/scripts/e2e-local.ts) で開示を請求し、VASP B の承認後に氏名を照合する。

## 12. 受付サービスの再起動

[受付サービス](../chain/execution/node.ts) は起動時に [Journal.bind](../chain/execution/journal.ts) で PostgreSQL のアドバイザリロックを取得し、配備情報を照合する。別のプロセスがロックを保持していれば起動しない。

[replay](../chain/execution/sequencer.ts) はログを記録順に読み、受付証を検証して [IntentBook.replay](../packages/shared/src/intent-book.ts) で依頼の状態を復元する。L2 の取り込み状況を確認すると `/leader` が成功し、新しい依頼を受け付ける。DB 接続が切れた場合は受付を停止し、再起動時にログを読み直す。

Sepolia の HA 構成で [op-conductor](op-stack.md#sequencer-の冗長化) が選ぶのは L2 ブロックを生成する Sequencer であり、受付サービスは 1 台で動作する。

## 13. Indexer の取り込み

- **きっかけ**　チェーンに新しいブロックができる。Indexer は画面や監査が検索しやすいように、チェーンの履歴を自分の DB に写す。
- **エントリポイント**　[`services/indexer/src/index.ts:80`](../services/indexer/src/index.ts#L80) で同期ワーカーを起動する。

```text
[ワーカー] indexerSync.run → sync               services/indexer/src/sync.ts
├─ header ──RPC──▶ Sequencer                    services/indexer/src/rpc.ts
├─ block  ──RPC──▶ Sequencer                    services/indexer/src/rpc.ts
└─ IndexerStore.append                          services/indexer/src/db/store.ts
   ├─ prepareDerived → indexDerived             services/indexer/src/db/derived.ts
   └─ verify → verifyBalances                   services/indexer/src/db/derived.ts
```

### ブロックを取り込む

1. [sync](../services/indexer/src/sync.ts) は最新の L2 履歴と保存済みのハッシュを比較する。再編成があれば未確定部分を分岐点から取り込み直し、確定済みの履歴を巻き戻す変更は拒否する。
2. [`services/indexer/src/rpc.ts:122`](../services/indexer/src/rpc.ts#L122) の `block` がブロックと実行レシートを取得する。取引の位置やハッシュ、ログの順番を照合し、`sync` が親ハッシュを確認する。1 回の同期で取り込むのは最大 32 ブロックである。
3. [`services/indexer/src/db/store.ts:132`](../services/indexer/src/db/store.ts#L132) の `append` は、ブロック、取引、イベントと確定高を同じ DB トランザクションで保存する。[indexDerived](../services/indexer/src/db/derived.ts#L185) は `Transfer` から残高履歴を、`Exchanged` から [GET /v1/swaps](../services/indexer/src/http.ts#L155) 用の索引を作る。保存後に [verifyBalances](../services/indexer/src/db/derived.ts#L344) で登録簿のバージョンや残高をチェーンと照合する。`finalizedBlock` は取り込み済みの確定高を示す。
4. 受付範囲の照会には [`services/indexer/src/rpc.ts:166`](../services/indexer/src/rpc.ts#L166) の `headerCommitments` が `ledgera_getReceiptCommitments` を使う。確定高と受付通番は別の単位である。

**テスト**　[同期テスト](../services/indexer/test/sync.test.ts) はチェーン再編成時の取り込みを検査する。

## 14. L1 投稿と確定の確認

[op-batcher](../chain/compose/docker-compose.chain.yml) が L2 のバッチを L1 に投稿する。[ローカル検証](../chain/scripts/test-local.ts) では `optimism_syncStatus` で新しい L2 ブロックが Finalized に達したことを確認し、RPC の確定高と Indexer の `finalizedBlock` を照合する。L1 のバッチだけでは受付前の拒否や未送信の依頼ログを復元できない。

## 取引がどの段階にあるかを調べる

| 確かめたいこと | 対応する関数 | 読み方 |
| --- | --- | --- |
| VASP が依頼を保存したか | [GET /v1/me/requests/:id](../services/vasp/src/http.ts#L260) | `requestId` で送金・交換の状態を確認する。交換は `submitted` だけでは受付済みかどうか分からない。`receiptSeq` が空なら次の行の RPC で照会する。 |
| 代理送信依頼がどこまで進んだか | [ledgera_getIntent](../chain/execution/rpc.ts) | `intentHash` または `vaspId` と `requestId` の組で照会する。`ack` は受領、`result.kind` は `accepted`・`rejected`・`expired` のいずれか。`denied` は提出を拒否した記録で、再提出後も残り得る。 |
| Sequencer が受け付けたか | [`chain/execution/rpc.ts`](../chain/execution/rpc.ts) の `proof` | `GET /v1/receipts/{hash}` の通番と署名を見る。`queued` は未処理、`forwarded` はブロックに収録済み。収録だけでは実行の成功は分からない。 |
| 受付後に送信が止まったか | [OP アダプター](../chain/execution/op.ts) | `GET /v1/status` の `blocked` で通番と停止理由を確認する。 |
| 取引が確定して成功したか | [wait](../chain/execution/op.ts) | `ledgera_waitForSettlement` の結果の `status` は成功が `0x1`、失敗が `0x0`。`null` は時間切れを示す。 |
| VASP が着金を確認したか | [`services/vasp/src/transfers.ts:268`](../services/vasp/src/transfers.ts#L268) の `track` | 受取側の入金履歴で取引ハッシュと金額を確認する。 |
| 検索・監査が追いついたか | [`services/indexer/src/db/store.ts:132`](../services/indexer/src/db/store.ts#L132) の `append` と [`services/auditor/src/db/store.ts:111`](../services/auditor/src/db/store.ts#L111) の `persist` | Indexer の `GET /v1/status` と監査の `GET /v1/fifo/summary` の高さをレシートのブロック番号と比較する。 |
