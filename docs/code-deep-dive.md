# コードをたどる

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

各サービスは、[`docker-compose.raft.yml:45`](../docker-compose.raft.yml#L45) で指定する RPC に接続する。HAProxy がリーダーの Sequencer にリクエストを送る。

### 用語

| 用語 | 意味 |
| --- | --- |
| VASP | 顧客の口座と鍵を預かる事業者。VASP A と VASP B の 2 社がある。 |
| 代理送信 | Gateway が署名付き依頼を外側の取引に包み、全 VASP 共通の鍵で署名してガス代を払う。 |
| Sequencer | 受付・順序決定・実行・確定を管理する。3 ノードのうち書き込めるのはリーダー 1 台。 |
| Raft ログ | etcd の過半数で複製する記録。取引の受付、代理送信依頼の受領・判定、ブロックの確定を記録する。 |
| 受付証 | 通番などに Sequencer が署名した記録。実行が成功したかどうかは示さない。 |
| 実行レシート | ブロックに入った取引の成否・ガス使用量・イベントを示す Ethereum 形式の記録。 |
| ワーカー | HTTP の応答とは別に動くループ。DB の未完了処理を進める。 |

## リポジトリの地図

| 場所 | 担当する処理 |
| --- | --- |
| [apps/web](../apps/web) | 顧客・事業者・監査者の画面、各サービスへの HTTP 中継 |
| [services](../services) | VASP、Gateway、コンソーシアム、Indexer、監査、発行体デモ |
| [contracts/src](../contracts/src) | 登録簿、トークン、代理送信、交換、トラベルルール |
| [packages](../packages) | ABI、配備設定、受付証と署名データの共通処理 |
| [chain/execution](../chain/execution) | Sequencer、etcd、RPC、Rust 実行プロセス、公開データの再構築 |
| [chain/scripts](../chain/scripts) | 初期化、配備、Raft の E2E、性能・障害試験 |

## 読む前に知っておくこと

### サービスごとの入口

アプリの起動ファイルは HTTP のルートとワーカーを組み立てる。Sequencer は各ノードで Rust の子プロセスも起動する。

| サービス | 起動ファイル | HTTP ルートの定義 | ワーカー |
| --- | --- | --- | --- |
| VASP | [services/vasp/src/index.ts](../services/vasp/src/index.ts) | [vaspApp](../services/vasp/src/http.ts#L79)、[disclosureRoutes](../services/vasp/src/disclosures.ts#L153)、[監査用ルート](../services/vasp/src/intents.ts#L298)、[treasuryRoutes](../services/vasp/src/treasury.ts#L11) | [代理送信の再試行・登録・送金と交換・AML の 4 本](../services/vasp/src/index.ts#L131) |
| Gateway | [services/gateway/src/index.ts](../services/gateway/src/index.ts) | [POST /v1/relays](../services/gateway/src/index.ts#L313) | [reconcile](../services/gateway/src/index.ts#L337) が送信を再開し、確定後にガス代を精算する |
| Sequencer | [`chain/execution/node.ts:11`](../chain/execution/node.ts#L11) の `startNode` | [`chain/execution/rpc.ts:219`](../chain/execution/rpc.ts#L219) の `rpcServer` | リース更新・同期・ブロック生成。 [`chain/execution/node.ts:41`](../chain/execution/node.ts#L41) の `run` |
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
| [3. tJPY と tUSD の発行](#3-tjpy-と-tusd-の発行) | VASP 管理者が発行体に発行を依頼する | demo-tools の `POST /v1/treasury/:vasp/issue` |
| [4. 自己勘定から顧客への振替](#4-自己勘定から顧客への振替) | VASP 管理者が顧客に入金する | demo-tools の `POST /v1/treasury/:vasp/deposit` |
| [5. 送金](#5-送金) | 顧客が送金を依頼する | VASP の `POST /v1/me/transfers` と送金ワーカー |
| [6. 両替と異通貨送金](#6-両替と異通貨送金) | 顧客が見積もりを取り、交換を依頼する | VASP の `POST /v1/me/swaps/quote`、`POST /v1/me/swaps` と送金ワーカー |
| [7. Sequencer の受付](#7-sequencer-の受付) | Gateway が代理送信するか、サービスが直接送信する | `POST /rpc` の `dispatch` |
| [8. ブロックの実行と確定](#8-ブロックの実行と確定) | リーダーが次のブロックを作る | `run` と `seal` |
| [9. AML アラートと口座遮断](#9-aml-アラートと口座遮断) | 入金を検知し、VASP 管理者が遮断を申請する | VASP の AML ワーカー、`POST /v1/admin/alerts/:id/request-freeze`、コンソーシアムの `POST /v1/proposals/:id/approve` |
| [10. 受付順の監査](#10-受付順の監査) | 一定間隔、または監査者の再検査 | `poll` と `POST /v1/fifo/run`。代理送信依頼は別の `auditIntents` で監査 |
| [11. アドレスの追跡と氏名の開示請求](#11-アドレスの追跡と氏名の開示請求) | 監査者がアドレスを調べ、氏名の開示を求める | 監査の `GET /v1/trace/:address`、`POST /v1/disclosures` |
| [12. Sequencer の切替](#12-sequencer-の切替) | 受付リーダーのリースが切れる | `startNode` の `run` |
| [13. Indexer の取り込み](#13-indexer-の取り込み) | チェーンに新しいブロックができる | Indexer の同期ワーカー |
| [14. Ethereum への公開と再構築](#14-ethereum-への公開と再構築) | 投稿者または検証者がツールを実行する | `publication.ts publish` / `verify` |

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
4. 続いて `prepareRegistry` は、`mutate` から渡された署名用の関数を通じて [`services/vasp/src/chain.ts:53`](../services/vasp/src/chain.ts#L53) の `build` を呼ぶ。`build` は `KycRegistry.registerAccount(顧客アドレス, 種別, 有効期限)` を呼び出す取引を組み立て、VASP の管理者鍵で署名する。`prepareRegistry` は `requestId` と `prevChainHash` を含む署名済み依頼を登録要求として保存する。
5. `mutate` は登録要求を [`services/vasp/src/customers.ts:24`](../services/vasp/src/customers.ts#L24) の `processRequest` に渡す。`processRequest` は [intents.forward](../services/vasp/src/intents.ts#L239) で Gateway に依頼を送る（[フロー 7](#7-sequencer-の受付)）。
6. 取引がチェーンで実行されると、[`contracts/src/KycRegistry.sol:173`](../contracts/src/KycRegistry.sol#L173) の `registerAccount` が動く。送信者が有効な VASP の管理者で、その VASP に顧客口座の登録権限があることを確かめ、顧客アドレスの所属 VASP・種別・状態（`ACTIVE`）・有効期限を登録簿に書き込む。
7. `processRequest` は [intents.finality](../services/vasp/src/intents.ts#L327) でチェーンの実行結果を最長 6 秒待ち、[`services/vasp/src/db/store.ts:312`](../services/vasp/src/db/store.ts#L312) の `settleRegistry` に渡す。成功していれば顧客を `approved` に更新し、登録取引のハッシュとブロック位置を保存する。登録が拒否・除外された場合や実行に失敗した場合は `error` にする。
8. 結果を待ちきれなかった場合、ハンドラは `REGISTRY_PENDING` を返すが、登録要求は DB に残る。ワーカーである [`services/vasp/src/customers.ts:79`](../services/vasp/src/customers.ts#L79) の `poll` が定期的に残っている登録要求から `processRequest` をやり直す。

停止と再開では、登録簿の操作が成功したときに `wallets.suspended` を更新する。停止要求が `registry_requests` に残っている間も、[ensureAvailable](../services/vasp/src/db/pending.ts#L31) は新たな送金・交換を拒否する。

**テスト**　[kyc.integration.test.ts](../services/vasp/test/kyc.integration.test.ts#L23) は応答が途切れても同じ依頼 ID・署名・ウォレットで登録を再開できることを確かめる。

## 3. tJPY と tUSD の発行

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
4. チェーンでは [`contracts/src/LedgerToken.sol:75`](../contracts/src/LedgerToken.sol#L75) の `mint` が動く。呼び出せるのは発行権限を持つアドレスだけである。残高を増やす前に、[`contracts/src/LedgerToken.sol:157`](../contracts/src/LedgerToken.sol#L157) の `_update` が発行先の保有資格と凍結の有無を確かめる。

発行体が宛先を直接指定する [POST /v1/issuer/mint](../services/demo-tools/src/index.ts#L67) は [tUSD のみ](../services/demo-tools/src/treasury.ts#L211)を扱う。tJPY は自己勘定へ発行してから顧客に振り替える。

発行体画面は demo-tools の `GET /v1/issuer/overview` に `token` で通貨を指定する。自己勘定への発行・顧客への入金・発行状況の取得では、通貨を省略すると tJPY が使われる。ハンドラ（[`services/demo-tools/src/index.ts:60`](../services/demo-tools/src/index.ts#L60)）は [`services/demo-tools/src/treasury.ts:110`](../services/demo-tools/src/treasury.ts#L110) の `issuerOverview` を呼び、同じブロック時点の総供給量と各 VASP の自己勘定残高をチェーンから読んで、DB の発行履歴と合わせて返す。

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

1. demo-tools の [deposit](../services/demo-tools/src/treasury.ts#L200) は VASP ごとに振替処理を直列化し、[send](../services/demo-tools/src/treasury.ts#L61) で `action: "deposit"` と `requestId`、振替先、金額を所属 VASP に送る。通貨が tJPY のときは `token` を省略する。
2. VASP の [POST /internal/treasury](../services/vasp/src/treasury.ts#L35) はデモ用トークンと依頼内容を確認する。保存済みの依頼があれば再署名せずに結果を照会する。新規の依頼なら、振替先が自社の有効な顧客であることを確かめる。
3. VASP は指定された通貨の `transfer` に自己勘定の鍵で署名し、署名付き代理送信依頼を DB に保存する。
4. Gateway が事前実行し、成功した場合のみ外側の取引に署名する。
5. チェーンでは [`contracts/src/LedgerForwarder.sol:127`](../contracts/src/LedgerForwarder.sol#L127) の `execute` が [`contracts/src/LedgerForwarder.sol:96`](../contracts/src/LedgerForwarder.sol#L96) の `_advance` を呼ぶ。`_advance` は依頼の署名者（自己勘定）の資格と直前のハッシュを検証する。続いて `_call` が署名者の名義でトークンの `transfer` を呼ぶ。トークン側では [`contracts/src/LedgerToken.sol:157`](../contracts/src/LedgerToken.sol#L157) の `_update` が、送り手と受け手の保有資格を確かめてから残高を移す。
6. VASP は最長 8 秒間、取引の確定を待つ。成功時は `confirmed` と取引ハッシュ、結果が不明なら `PENDING`（HTTP 503）を返す。

**テスト**　[`chain/scripts/e2e-raft.ts:145`](../chain/scripts/e2e-raft.ts#L145) で両 VASP に発行し、同じキーで再送しても重複発行されないことを確かめる。[`chain/scripts/e2e-raft.ts:157`](../chain/scripts/e2e-raft.ts#L157) で自己勘定から顧客に振り替え、両方の残高を照合する。

## 5. 送金

- **きっかけ**　顧客がウォレット画面で宛先・通貨・金額を入力して送金する。画面は VASP の `POST /v1/me/transfers` を呼ぶ。 [`apps/web/src/wallet.tsx:263`](../apps/web/src/wallet.tsx#L263)
- **エントリポイント**　2 つある。
  - 受付: [`services/vasp/src/http.ts:155`](../services/vasp/src/http.ts#L155) にある `POST /v1/me/transfers` のハンドラ。
  - 未完了の送金を進める処理: [`services/vasp/src/transfers.ts:380`](../services/vasp/src/transfers.ts#L380) にある送金ワーカーの `poll`。VASP の起動時に [`services/vasp/src/index.ts:134`](../services/vasp/src/index.ts#L134) で開始する。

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
│  ├─ transferChain.recipient / needsTravelRule services/vasp/src/transfer-chain.ts
│  └─ travelRuleService.begin                   services/vasp/src/travel-rules.ts
├─ tr_pending
│  └─ travelRuleService.advance ──HTTP──▶ 受取側 VASP POST /vasp/v1/travel-rule/transfers
│        └─ 受取側: travelRuleService.receive、手動承認なら decide
├─ created（承認が不要）または tr_approved
│  ├─ TransferStore.prepare → plan → sign → reserve
│  └─ sequencerRelay.forward → Gateway → Sequencer POST /rpc（フロー 7）
│        └─ EVM: LedgerForwarder.execute → LedgerToken.transfer / transferWithTravelRule
└─ submitted
   └─ resolveInclusion → confirm                services/vasp/src/transfers.ts
```

![送金側と受取側の VASP の間を流れる電文と、チェーンに渡す署名付き承認](figures/travel-rule-data-flow.drawio.svg)

### 受付

1. ハンドラはログイン中の顧客を特定し、入力を検証して [`services/vasp/src/transfers.ts:399`](../services/vasp/src/transfers.ts#L399) の `create` を呼ぶ。
2. [TransferStore.create](../services/vasp/src/db/transfers.ts#L140) は顧客のウォレットをロックし、同じ依頼なら保存済みの送金を返す。新規の送金なら KYC、停止・キャンセルの有無、[処理中の操作](../services/vasp/src/db/transfers.ts#L78)を確認し、`created` で保存する。先行する送金が `submitted` なら、確定前でも次の送金を受け付ける。処理中の交換があれば受け付けない。

初回の処理後に `failed` で受付通番がなければ、ハンドラは応答の状態を `rejected` にして HTTP 422 を返す。DB 上は `failed` のままである。それ以外の送金レコードは HTTP 202 で返す。

### 宛先を確かめる

3. ワーカーの `poll` は [sweep](../services/vasp/src/transfers.ts#L345) で未完了の送金を一度に最大 50 件取り出し、順に `route` を呼ぶ。`submitted` なら手順 15 に進む。まだ `submitted` でなくても、署名済み依頼があれば作り直さず手順 13 に進む。
4. 署名の準備に入ると、`route` は [signer](../services/vasp/src/db/transfers.ts#L241) で顧客の鍵を復元する。`created` なら [`services/vasp/src/transfer-chain.ts:158`](../services/vasp/src/transfer-chain.ts#L158) の `recipient` で、宛先が登録簿で保有資格を持つことと所属 VASP を調べる。資格がなければ送金を `failed` にする。
5. 続いて [`services/vasp/src/transfer-chain.ts:173`](../services/vasp/src/transfer-chain.ts#L173) の `needsTravelRule` を呼ぶ。この関数はチェーンの [`contracts/src/TravelRuleCompliance.sol:29`](../contracts/src/TravelRuleCompliance.sol#L29) にある `requiresTravelRule` を読む。送り手と受け手がどちらも顧客で、所属 VASP が異なるときに承認が必要になる。承認が必要なのに受取人の氏名がなければ `BENEFICIARY_NAME_REQUIRED` で失敗する。承認が不要なら手順 11 に進む。

### トラベルルールの承認を得る（VASP をまたぐ送金のみ）

6. `route` は [`services/vasp/src/travel-rules.ts:351`](../services/vasp/src/travel-rules.ts#L351) の `begin` を呼ぶ。`begin` は送金人の氏名・生年月日・住所と受取人の氏名・アドレスを入れた電文を作り、ランダムな参照 ID を付ける。[`services/vasp/src/db/travel-rules.ts:184`](../services/vasp/src/db/travel-rules.ts#L184) の `TravelRuleStore.begin` が電文を保存し、送金を `tr_pending` にする。
7. `tr_pending` の送金では [advance](../services/vasp/src/travel-rules.ts#L371) が[電文の送信と照会](../services/vasp/src/travel-rules.ts#L188)を行う。受取側から応答を得るまでは `POST /vasp/v1/travel-rule/transfers` で同じ電文を送る。受取側が `pending` を返した後は `GET /vasp/v1/travel-rule/transfers/:refId` で照会する。送付側はリクエストに、受取側は応答に HTTP 署名を付ける。
8. 受取側 VASP では、[`services/vasp/src/http.ts:347`](../services/vasp/src/http.ts#L347) のハンドラが HTTP 署名を検証し、[`services/vasp/src/travel-rules.ts:278`](../services/vasp/src/travel-rules.ts#L278) の `receive` を呼ぶ。`receive` は受取人が自社の承認済み顧客であることを確かめ、電文の氏名と登録氏名を照合して、[`services/vasp/src/db/travel-rules.ts:91`](../services/vasp/src/db/travel-rules.ts#L91) の `inbox` で保存する。氏名の一致・不一致は記録するが、それだけで承認の可否は決めない。
9. [TRAVEL_RULE_AUTO_APPROVE](../services/vasp/src/env.ts#L45) が有効なら `receive` が署名付き承認を作る。既定では管理者が判断する。承認すると、`POST /v1/admin/travel-rule/:refId/approve` のハンドラ（[`services/vasp/src/http.ts:396`](../services/vasp/src/http.ts#L396)）が [`services/vasp/src/travel-rules.ts:324`](../services/vasp/src/travel-rules.ts#L324) の `decide` を呼ぶ。`decide` は [`services/vasp/src/travel-rules.ts:86`](../services/vasp/src/travel-rules.ts#L86) の `proof` で「署名付き承認」を作る。これは参照 ID・当事者・通貨・金額・期限に、受取側 VASP のトラベルルール用の鍵で署名したものである。
10. 送付側の `advance` は、受取側から返された署名付き承認を [`services/vasp/src/travel-rules.ts:99`](../services/vasp/src/travel-rules.ts#L99) の `approved` で検証する。承認内容が電文と一致し、署名を登録簿の受取側 VASP の鍵で検証できれば、[`services/vasp/src/db/travel-rules.ts:231`](../services/vasp/src/db/travel-rules.ts#L231) の `TravelRuleStore.advance` が送金を `tr_approved` にする。受取側から拒否が返れば `tr_rejected`、送付側で期限切れを検知すれば `tr_expired` で終了する。

### チェーンに送る

11. `tr_approved` なら [approval](../services/vasp/src/travel-rules.ts#L377) が署名付き承認の期限を再確認する。`route` は受付ログの末尾の次の通番を、再開時の検索開始位置として取得する。
12. [TransferStore.prepare](../services/vasp/src/db/transfers.ts#L273) は、確定残高から凍結額と同じ通貨の[予約額](../services/vasp/src/db/pending.ts#L52)を引く。支払える場合は [plan](../services/vasp/src/transfer-chain.ts#L181) が承認の有無に応じて `transferWithTravelRule` か `transfer` を選ぶ。[sign](../services/vasp/src/transfer-chain.ts#L77) が顧客の鍵で署名し、[reserve](../services/vasp/src/db/pending.ts#L73) が支払額を予約する。署名済み依頼、検索開始位置、次の署名に使うハッシュは同じ DB トランザクションで保存する。
13. 新規の依頼は [sequencerRelay.forward](../services/vasp/src/sequencer-relay.ts#L93) から Gateway に送る（[フロー 7](#7-sequencer-の受付)）。再開時は [find](../services/vasp/src/sequencer-relay.ts#L124) で同じ呼び出しデータを持つ受付証を探し、なければ確定結果を調べてから再送する。受付証があれば `txHash` と `receiptSeq` を保存して `submitted` にする。応答が不明なら状態を変えずに次の処理を待つ。
14. チェーンでは [`contracts/src/LedgerForwarder.sol:127`](../contracts/src/LedgerForwarder.sol#L127) の `execute` が、署名者である顧客の資格と直前の取引連鎖ハッシュを確かめ、顧客の名義でトークンを呼ぶ。VASP をまたぐ送金では [`contracts/src/LedgerToken.sol:60`](../contracts/src/LedgerToken.sol#L60) の `transferWithTravelRule` が、[`contracts/src/TravelRuleCompliance.sol:40`](../contracts/src/TravelRuleCompliance.sol#L40) の `consume` を呼ぶ。`consume` は承認の内容が実際の送金と一致すること、期限内であること、未使用であること、署名者が受取側 VASP の鍵であることを確かめる。その後 [`contracts/src/LedgerToken.sol:157`](../contracts/src/LedgerToken.sol#L157) の `_update` が保有資格と凍結を確かめて残高を移す。承認が必要な送金を通常の `transfer` で送ると、`_update` が `TravelRuleRequired` で取引を失敗させる。

### 結果を確かめる

15. `route` は受付後、HTTP 応答を待たせずに [finality](../services/vasp/src/intents.ts#L327) で最長 6 秒待って再び `route` を呼ぶ。受付後の除外は `EXCLUDED` として失敗にする。[resolveInclusion](../services/vasp/src/transfers.ts#L72) は [execution](../services/vasp/src/transfer-chain.ts#L269) で呼び出しデータ、`ChainHashUpdated` と `Transfer` の内容を照合する。実行が成功し、移転先・金額が一致してブロックの確定も確認できれば、[confirm](../services/vasp/src/transfers.ts#L90) が `confirmed` とブロック位置を記録する。取引ハッシュだけで判定できないときは [finalizedRequest](../services/vasp/src/transfer-chain.ts#L232) が署名者と `prevChainHash` から確定イベントを探す。
16. VASP をまたぐ送金では、送付側の [`services/vasp/src/travel-rules.ts:393`](../services/vasp/src/travel-rules.ts#L393) の `report` が、受取側 VASP に取引ハッシュを通知する。[受取側のハンドラ](../services/vasp/src/http.ts#L377) は [confirm](../services/vasp/src/travel-rules.ts#L314) で入金記録と確定イベントの両方を照合する。

### 受取側で入金を記録する

17. 受取側 VASP でも同じワーカーが動いている。`sweep` は最初に [`services/vasp/src/transfers.ts:268`](../services/vasp/src/transfers.ts#L268) の `track` を呼ぶ。`track` は新しいブロックごとに [`services/vasp/src/transfer-chain.ts:386`](../services/vasp/src/transfer-chain.ts#L386) の `events` で移転イベントを読み、[`services/vasp/src/db/transfers.ts:412`](../services/vasp/src/db/transfers.ts#L412) の `saveBlock` に渡す。`saveBlock` は宛先が自社顧客のイベントを入金として保存する。この入金はフロー 9 の AML 検知の対象になる。
18. `track` は確定ブロックを順番に読む。保存済みの確定高を下回る応答やハッシュの不一致を検出した場合は、送金・入金の履歴を巻き戻さずにその回の取り込みを中断する。

異通貨送金では [events](../services/vasp/src/transfer-chain.ts#L386) が `Exchanged` と受取通貨の `Transfer` を照合する。第三者宛てなら、在庫を出した自己勘定ではなく支払人を入金の相手として記録し、両替指図のハッシュを参照 ID にする。Mock USDC は交換による受け取りだけを入金として扱う。

### 連続送金と失敗時のキャンセル

同じ顧客が続けて送金するとき、2 件目は 1 件目の実行後に見込まれるハッシュを `prevChainHash` に使う。確定後は [settle](../services/vasp/src/db/pending.ts#L100) が署名順に確定ハッシュを進め、予約を解放する。チェーンだけが先に進んだ場合、`reservation` は DB の照合が済むまで次の署名を待つ。確定残高から同じ支払いを二度引かないためである。

署名後に失敗した場合、VASP はすぐには予約を解放しない。未精算の署名がすべて失敗すると、[invalidate](../services/vasp/src/transfers.ts#L295) が [cancellation](../services/vasp/src/db/pending.ts#L153) で宛先ゼロ・ガス指定ゼロ・データなしの依頼に署名する。`LedgerForwarder.execute` は資産を動かさずにハッシュだけを進める。VASP は確定イベントと新しいハッシュを確認してから [finishCancellation](../services/vasp/src/db/pending.ts#L184) で予約を解放する。元の送金は `failed` のまま残る。

### 履歴を表示する

[ウォレット](../apps/web/src/wallet.tsx#L177) は [GET /v1/me/requests/:id](../services/vasp/src/http.ts#L260) を `requestId` で照会する。送金と交換のどちらも、通常の JSON 応答と、変更時に状態を送る `text/event-stream`（SSE）に対応する。送金 ID で 1 件を読む場合は [GET /v1/me/transfers/:id](../services/vasp/src/http.ts#L181) を使う。

管理画面は VASP の `GET /v1/admin/transfers` を呼ぶ。ハンドラ（[`services/vasp/src/http.ts:193`](../services/vasp/src/http.ts#L193)）は [`services/vasp/src/transfers.ts:419`](../services/vasp/src/transfers.ts#L419) の `history` を呼び、`history` は [`services/vasp/src/db/transfers.ts:211`](../services/vasp/src/db/transfers.ts#L211) の `TransferStore.history` で自社の DB から送金と入金の明細を読む。

**テスト**　[`chain/scripts/e2e-raft.ts:209`](../chain/scripts/e2e-raft.ts#L209) の `status` で送金の状態を追い、承認後に残高と監査を確認する。履歴のページ送りと確定済みの登録情報との不一致の検出は [`services/vasp/test/transfers.integration.test.ts:15`](../services/vasp/test/transfers.integration.test.ts#L15) を参照。[連続送金のテスト](../services/vasp/test/continuous-transfers.integration.test.ts#L21) は通貨別の予約と二重署名の防止を、[Raft E2E](../chain/scripts/e2e-raft.ts#L376) は Gateway の拒否後にキャンセルして送金を再開できることを確かめる。

<a id="6-tjpy-と-tusd-の交換"></a>

## 6. 両替と異通貨送金

- **きっかけ**　顧客が[ウォレット](../apps/web/src/wallet.tsx#L362)で両替事業者と通貨を選び、見積もりを取って[交換を依頼する](../apps/web/src/wallet.tsx#L389)。本人宛ての両替と第三者宛ての異通貨送金は同じ API を使う。対象は tJPY、tUSD、Mock USDC（`mockUsdc`）の 3 通貨である。通常の送金 API で指定できるのは tJPY と tUSD だけである。
- **エントリポイント**　VASP の [POST /v1/me/swaps/quote](../services/vasp/src/http.ts#L228)、[POST /v1/me/swaps](../services/vasp/src/http.ts#L245) と、送金ワーカーから呼ぶ [swapService.sweep](../services/vasp/src/swaps.ts#L197)。

```text
[管理者] POST /v1/admin/swaps/settings → configure → signBatch → Gateway
[顧客]   POST /v1/me/swaps/quote → acquire → ExchangeRegistry.quote → SwapStore.quote
         POST /v1/me/swaps → submit → SwapStore.submit

[ワーカー] transfers.poll → swaps.sweep → process   services/vasp/src/swaps.ts
├─ 必要なら travelRule.exchangeProof
├─ SwapStore.prepare → swapChain.funding → plan
├─ sequencerRelay.forward → Gateway → Sequencer（フロー 7）
│  └─ EVM: LedgerForwarder → ExchangeExecutor.exchange / exchangeTransfer
└─ settle → swapChain.receipt → confirm
```

### 交換条件の登録と見積もり

1. 両替事業者が[管理画面](../apps/web/src/swap-history.tsx#L131)から [POST /v1/admin/swaps/settings](../services/vasp/src/http.ts#L336) を呼ぶ。[configure](../services/vasp/src/quotes.ts#L98) は 3 通貨の在庫に対する `approve` と [ExchangeRegistry.setTerms](../contracts/src/ExchangeRegistry.sol#L51) を自己勘定の鍵でまとめて署名する。交換条件は方向別に 6 組あり、有効期間は 24 時間。登録時には両替権限、自己勘定の資格、[通貨の組み合わせ](../contracts/src/CurrencyRegistry.sol#L29)を確認する。
2. [acquire](../services/vasp/src/quotes.ts#L170) は同じ確定ブロックの交換条件と受取人の資格を調べる。`vaspId` を省略すると自社の条件を使い、`recipient` を省略すると本人宛てになる。他社の顧客宛てなら受取人の氏名も必要になる。
3. [ExchangeRegistry.quote](../contracts/src/ExchangeRegistry.sol#L74) は、支払額（`sellAmount`）を固定すると受取額を切り捨て、受取額（`buyAmount`）を固定すると支払額を切り上げる。[SwapStore.quote](../services/vasp/src/db/swaps.ts#L46) は見積もりを `quoted` で保存する。期限は最長 10 分で、交換条件の有効期限を超えない。
4. [SwapStore.submit](../services/vasp/src/db/swaps.ts#L94) は見積もりの期限と同じ顧客の未完了の送金・交換を確認し、`quoteId` に `requestId` を対応付ける。送金と違い、交換はこの時点で `submitted` になる。まだ署名も Sequencer の受付も済んでいない場合がある。`receiptSeq` に通番が入っていれば、VASP は受付証を確認済みである。

### 署名と約定

5. [process](../services/vasp/src/swaps.ts#L104) は支払人と受取人の所属 VASP が異なる場合に [exchangeProof](../services/vasp/src/travel-rules.ts#L229) で受取側の承認を得る。参照 ID は両替指図のハッシュで、承認対象には最終受取人・受取通貨・受取額が含まれる。両替事業者の個別承認は求めない。
6. [funding](../services/vasp/src/swap-chain.ts#L48) で支払人の資格と使える残高を調べ、[plan](../services/vasp/src/swap-chain.ts#L78) が支払通貨に応じて署名済み依頼を作る。tJPY・tUSD は 支払上限までの `approve`、交換、`approve(0)` を [executeAll](../contracts/src/LedgerForwarder.sol#L141) で一括実行する。Mock USDC の場合は、両替指図のハッシュを nonce とする `ReceiveWithAuthorization` の署名を交換の呼び出しに添える。
7. 本人宛ての [exchange](../contracts/src/ExchangeExecutor.sol#L77) と第三者宛ての [exchangeTransfer](../contracts/src/ExchangeExecutor.sol#L82) は、どちらも [_execute](../contracts/src/ExchangeExecutor.sol#L94) で現在の条件から金額を再計算する。支払上限または最低受取額を満たすことを確かめる。トラベルルールの承認が必要な場合は、[consumeExchange](../contracts/src/TravelRuleCompliance.sol#L57) で承認済みの受取額と約定額の一致も確認する。その後、支払通貨を自己勘定へ、受取通貨を受取人へ移す。片方でも失敗すると承認の消費も含めて全体が巻き戻る。
8. [settle](../services/vasp/src/swaps.ts#L26) は [swapChain.receipt](../services/vasp/src/swap-chain.ts#L158) で提出した呼び出しデータと `ChainHashUpdated`、`Exchanged` を照合する。確定後、実際の支払額と受取額を `settledIn`、`settledOut` に保存する。

**テスト**　[コントラクトテスト](../contracts/test/ExchangeExecutor.t.sol)で丸め、権限、承認の再利用と失敗時の巻き戻しを、[E2E](../e2e/swaps.ts)でレート変更、他社を指定した異通貨送金と外部通貨の両替を確認する。

## 7. Sequencer の受付

- **きっかけ**　発行体や Safe の操作を担うサービスが直接送信するか、VASP の依頼を受けた Gateway が代理送信する。
- **エントリポイント**　[`chain/execution/rpc.ts:219`](../chain/execution/rpc.ts#L219) の `rpcServer`。単独の要求は [`chain/execution/rpc.ts:220`](../chain/execution/rpc.ts#L220) の `dispatch` に入る。

```text
[代理送信] intents.forward → append → resolve → deliver    services/vasp/src/intents.ts
└─ POST /v1/relays → processRelay                         services/gateway/src/index.ts
   ├─ ledgera_ackIntent → changeIntent → appendEvent
   └─ withPayer → recover → eth_call(pending)
      ├─ 成功: 署名・保存 → submit → ledgera_submitIntent → changeIntent → admit
      └─ Revert: ledgera_rejectIntent → changeIntent → appendEvent

[直接送信] ledgera_sendRawTransaction → dispatch → node.batch → admit

[共通] admit                                             chain/execution/sequencer.ts
├─ validate → account → Read → State::query → eligible
├─ signReceipt → hashReceiptEntry                        packages/shared/src/receipt.ts
├─ Journal.append → etcd kv/txn                          chain/execution/raft.ts
└─ 受付を索引に登録 → RPC で応答
```

### Gateway が依頼を受け取る

1. VASP の [append](../services/vasp/src/intents.ts#L94) は署名済みの呼び出しデータのハッシュ、依頼 ID、署名者、期限、VASP ID をまとめて VASP の鍵で署名し、`intents` に保存する。[deliver](../services/vasp/src/intents.ts#L129) が依頼を Gateway に送る。
2. Gateway の [processRelay](../services/gateway/src/index.ts#L203) は VASP の署名を確認し、[validateCalls](../packages/shared/src/intent.ts#L262) で依頼の署名者・宛先・操作・ガス上限を検査する。初回は `ledgera_ackIntent` で受領を記録する。この `ack` は取引の受付証ではなく、まだ通番はない。
3. 確定ブロックの時刻が依頼の期限を過ぎていれば、`ledgera_expireIntent` で期限切れを記録する。それ以外は署名者の所属 VASP を確認し、[reserve](../services/gateway/src/index.ts#L187) で VASP ごとの日次件数枠と費用枠を確保する。枠を確保できない場合は未処理のまま HTTP 202 を返す。
4. [withPayer](../services/gateway/src/index.ts#L176) は共通口座からの送信を直列化する。送信結果が不明な取引の処理を [recover](../services/gateway/src/index.ts#L181) で再開してから、新しい依頼を `eth_call(pending)` で事前実行する。[pendingRead](../chain/execution/sequencer.ts#L218) は未処理の取引を受付順にまとめ、Rust の [Command::Pending](../chain/execution/src/main.rs#L378) が確定状態のコピーに適用してから照会に答える。
5. 事前実行で Revert し、その間に確定ブロックが変わっていなければ、Gateway は拒否理由に署名して `ledgera_rejectIntent` で拒否を記録する。事前実行が成功すれば共通口座の `pending` nonce を使って外側の取引に署名し、DB に保存してから [submit](../services/gateway/src/index.ts#L157) で `ledgera_submitIntent` を呼ぶ。

### Sequencer が通番を割り当てる

1. `dispatch` は書き込み権を確かめる。直接送信の `node.batch` と代理送信の [changeIntent](../chain/execution/sequencer.ts#L431) は、どちらも [ordered](../chain/execution/sequencer.ts#L714) でブロック生成や同期と直列化する。代理送信では [IntentBook.check](../packages/shared/src/intent-book.ts#L40) が依頼と外側の取引を照合する。さらに `pending` 状態で署名者の `prevChainHash`、所属・種別・状態を確認してから `admit` に進む。
2. [`chain/execution/sequencer.ts:318`](../chain/execution/sequencer.ts#L318) の `admit` は入力ごとに [`chain/execution/sequencer.ts:233`](../chain/execution/sequencer.ts#L233) の `validate` を呼ぶ。署名から外側の送信者を復元し、チェーン ID、重複、許可リスト、ガス、nonce を検査する。先に受け付けた未処理分のガス代上限と送金額も予約する。直接送信では、Gateway の共通口座からの取引と Forwarder 宛ての取引を `INTENT_REQUIRED` で拒否する。
3. [`chain/execution/sequencer.ts:187`](../chain/execution/sequencer.ts#L187) の `account` から Rust の [`chain/execution/src/main.rs:170`](../chain/execution/src/main.rs#L170) の `State::query` に問い合わせる。確定状態で外側の送信者が KYC や残高の条件を満たさなければ、通番を割り当てない。
4. `admit` は直前のハッシュと次の通番を使い、[`packages/shared/src/receipt.ts:57`](../packages/shared/src/receipt.ts#L57) の `signReceipt` で署名する。[`packages/shared/src/receipt.ts:49`](../packages/shared/src/receipt.ts#L49) の `hashReceiptEntry` が次の受付の `prevHash` を決める。最初の値は [`packages/shared/src/receipt.ts:40`](../packages/shared/src/receipt.ts#L40) の `receiptGenesisHash` から得る。
5. [Journal.append](../chain/execution/raft.ts#L93) が書き込み権とログ位置を検査し、受付記録を etcd に書く。代理送信では `accepted` の監査記録と取引の受付を同じレコードに入れる。追記後に `admit` が索引を更新する。`eth_sendRawTransaction` は取引ハッシュだけを、`ledgera_sendRawTransaction` は取引ハッシュに加えて [proof](../chain/execution/rpc.ts#L60) が作る受付証を返す。`ledgera_submitIntent` は通番と取引ハッシュを含む依頼の状態を返す。

### 代理送信の結果を照合する

Gateway の事前実行で拒否した `rejected` と、Sequencer が提出された取引を受け付けなかった `denied` は異なる。前者は依頼の最終結果だが、後者ではまだ依頼は完了しない。Gateway は拒否された取引ハッシュを確認してから保存した送信内容と nonce をクリアし、再提出できるようにする。

VASP の `deliver` は応答が不明なら `ledgera_getIntent` で結果を照会する。受付済みなら `ledgera_getReceipt` で受付証を取得し、署名・取引ハッシュ・通番・呼び出しデータを検証して `intent_results` に保存する。結果が得られない場合は [poll](../services/vasp/src/intents.ts#L280) が保存済みの依頼を再送する。Gateway の [reconcile](../services/gateway/src/index.ts#L337) は確定後に実際のガス代を記録する。

**テスト**　[一時クラスタのテスト](../chain/scripts/test-raft.ts#L112) は同じ受領記録と取引を再送しても受付が重複しないことを確かめる。取引の実行結果は次のフローで決まる。

## 8. ブロックの実行と確定

- **きっかけ**　書き込み権を持つノードで、現在の秒が直前の確定ブロックの時刻を超える。
- **エントリポイント**　[`chain/execution/node.ts:41`](../chain/execution/node.ts#L41) の `run` と、[`chain/execution/sequencer.ts:556`](../chain/execution/sequencer.ts#L556) の `seal`。Rust 側は [`chain/execution/src/main.rs:340`](../chain/execution/src/main.rs#L340) の `main` が入力を読む。

```text
run → ordered → seal                            chain/execution/sequencer.ts
├─ 先頭から処理範囲を決定
├─ Propose → 仮状態で State::execute            chain/execution/src/main.rs
│  ├─ eligible → EVM 実行または除外
│  └─ 取引・レシート・状態ルートとヘッダーを計算
├─ Journal.append（確定記録）                  chain/execution/raft.ts
├─ Commit → Archive::save → 確定状態を更新       chain/execution/src/storage.rs
└─ 取引位置、除外理由、処理済み通番を反映
```

![受付と確定を別々に記録し、確定後にだけ実行結果を公開する](figures/block-finality.drawio.svg)

1. `seal` は [batchAt](../chain/execution/sequencer.ts#L196) で未処理の先頭から最大 200 件を取り出す。次の 1 件で宣言ガスの合計が上限を超えるなら、そこで区切る。処理範囲の末尾ハッシュと生取引を `Propose` で渡す。
2. `main` は確定状態を複製し、[`chain/execution/src/main.rs:243`](../chain/execution/src/main.rs#L243) の `State::execute` を呼ぶ。各取引の直前に [`chain/execution/src/main.rs:123`](../chain/execution/src/main.rs#L123) の `eligible` が [`contracts/src/libraries/RegistryLayout.sol:12`](../contracts/src/libraries/RegistryLayout.sol#L12) の `Layout` に従ってストレージを読む。同じブロック内で先に適用した遮断も見える。
3. 無効な取引は `excluded` に理由を記録して除く。EVM で Revert した取引は失敗レシートを作る。`State::execute` は取引とレシートのルートに加え、[`chain/execution/src/main.rs:86`](../chain/execution/src/main.rs#L86) の `state_root` で実行後の状態ルートを計算する。
4. `seal` は親ハッシュ、`extraData`、除外を除いた取引列の一致を確認し、`Journal.append` でブロックハッシュ、結果のダイジェスト、時刻、処理済み通番を確定記録にする。ここまで仮状態を確定結果としては返さない。
5. `Commit` で仮状態のハッシュを再確認する。[`chain/execution/src/storage.rs:41`](../chain/execution/src/storage.rs#L41) の `Archive::save` が MDBX に保存し、`main` が状態を切り替える。最後に `seal` が実行位置と除外理由を登録し、予約額を解放して処理済み通番を進める。

[確定記録](../chain/execution/sequencer.ts#L582) の `through` は処理済みの末尾通番、`admitted` はその時点で受け付けた末尾通番を表す。たとえば 250 件を受け付けて最初の 200 件を処理すると、`through = 200`、`admitted = 250` になる。代理送信の監査用には、依頼ログの末尾とブロックハッシュを結び付けた署名付きの `checkpoint` も残す。次のブロックに持ち越した 50 件も受付済みとして監査できる。

**テスト**　[`chain/scripts/test-raft.ts:277`](../chain/scripts/test-raft.ts#L277) はガス上限による繰り越し、無効取引の除外と nonce の再利用、100 ブロックをまたぐ再起動と履歴照会を確認する。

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
            └─ EVM: ConsortiumSafe → KycRegistry.blockAccount
```

### 入金を検知する

1. `poll` は 5 秒おきに [`services/vasp/src/alerts.ts:199`](../services/vasp/src/alerts.ts#L199) の `evaluate` を呼ぶ。`evaluate` は、フロー 5 の手順 17 で保存した入金のうち未評価のものを取り出す。
2. `evaluate` は入金ごとに [`services/vasp/src/aml-rules.ts:31`](../services/vasp/src/aml-rules.ts#L31) の `amlFindings` を呼ぶ。送り手が顧客のとき、金額がしきい値以上なら `LARGE_AMOUNT`、受取人の氏名が監視リストにあれば `WATCHLIST` と判定する。該当した入金はアラートとして保存し、管理画面に表示する。異通貨送金では、フロー 5 で入金の相手として記録した支払人の種別を使う。Mock USDC のしきい値には [tUSD と同じ設定](../services/vasp/src/index.ts#L123)を使う。

### VASP が遮断を申請する

3. 申請のハンドラは [`services/vasp/src/alerts.ts:254`](../services/vasp/src/alerts.ts#L254) の `freeze` を呼ぶ。`freeze` は申請の理由 ID をアラートに記録し、[`services/vasp/src/alerts.ts:170`](../services/vasp/src/alerts.ts#L170) の `synchronize` を経て [`services/vasp/src/alerts.ts:123`](../services/vasp/src/alerts.ts#L123) の `connect` を呼ぶ。
4. `connect` は、同じ申請がコンソーシアムに登録済みでないことを確かめ、コンソーシアムの `POST /v1/proposals` に `BLOCK_ACCOUNT`（口座の遮断）を申請する。リクエストには VASP の鍵で HTTP 署名を付ける。
5. コンソーシアムでは、[`services/consortium/src/http.ts:48`](../services/consortium/src/http.ts#L48) のハンドラが HTTP 署名を検証し、[`services/consortium/src/service.ts:396`](../services/consortium/src/service.ts#L396) の `create` を呼ぶ。`create` は [`services/consortium/src/proposals.ts:93`](../services/consortium/src/proposals.ts#L93) の `proposalCall` で `KycRegistry.blockAccount(アドレス, 理由 ID)` の呼び出しデータを作る。[`services/consortium/src/safe.ts:209`](../services/consortium/src/safe.ts#L209) の `identify` が、この呼び出しを `ConsortiumSafe` から実行するときの取引ハッシュを求める。`create` は申請を DB に保存する。VASP は、返ってきた申請 ID をアラートに記録する。

### 構成員が承認し、実行する

6. 承認と実行は別々の HTTP リクエストである。ハンドラは [`services/consortium/src/service.ts:427`](../services/consortium/src/service.ts#L427) の `approve` か [`services/consortium/src/service.ts:429`](../services/consortium/src/service.ts#L429) の `execute` を呼び、どちらも [`services/consortium/src/service.ts:239`](../services/consortium/src/service.ts#L239) の `mutate` に進む。
7. 承認のとき、`mutate` は [`services/consortium/src/safe.ts:391`](../services/consortium/src/safe.ts#L391) の `approve` を呼ぶ。`approve` は、Safe の `approveHash` を呼ぶ取引に構成員の鍵で署名する。実行のとき、`mutate` は必要な人数（3 人中 2 人）の承認がチェーンに記録されていることを確かめ、[`services/consortium/src/safe.ts:398`](../services/consortium/src/safe.ts#L398) の `execute` を呼ぶ。`execute` は、Safe の `execTransaction` を呼ぶ取引に署名する。
8. `mutate` は署名済み取引を DB に保存し、[`services/consortium/src/service.ts:229`](../services/consortium/src/service.ts#L229) の `deliver` を呼ぶ。`deliver` は [`services/consortium/src/service.ts:169`](../services/consortium/src/service.ts#L169) の `reconcile` に進み、[`packages/shared/src/sequencer.ts:74`](../packages/shared/src/sequencer.ts#L74) の `submit` で Sequencer の `POST /rpc` に送る（フロー 7）。結果を待ちきれなかった操作は、ワーカーである [`services/consortium/src/service.ts:452`](../services/consortium/src/service.ts#L452) の `poll` がやり直す。
9. 実行の取引がチェーンに入ると、Safe が [`contracts/src/KycRegistry.sol:140`](../contracts/src/KycRegistry.sol#L140) の `blockAccount` を呼ぶ。呼び出せるのはコンソーシアムの Safe だけである。`blockAccount` は [`contracts/src/KycRegistry.sol:364`](../contracts/src/KycRegistry.sol#L364) の `_changeAccount` を通して、登録簿の状態を `BLOCKED` に書き換える。
10. VASP の AML ワーカーは [`services/vasp/src/alerts.ts:231`](../services/vasp/src/alerts.ts#L231) の `scanProposals` で申請の状態を照会する。申請が実行済みで、登録簿でも遮断されていれば、アラートを `frozen` にする。

### 遮断した口座の取引が拒否される箇所

受付・実行時に検査する外側の送信者と、実際に資産を移す顧客は異なる。顧客の送金では Gateway が外側の送信者になる。

| 箇所 | 検査する関数 | 検査の対象 |
| --- | --- | --- |
| 代理送信の受付 | [changeIntent](../chain/execution/sequencer.ts#L431) が `pending` 状態を確認する。通常の送金で署名者が `ACTIVE` でなければ `SENDER_NOT_ALLOWED` で提出を拒否する | 署名者の所属・種別・状態。自己勘定からの振替では宛先も検査する |
| Sequencer の受付 | [`chain/execution/sequencer.ts:233`](../chain/execution/sequencer.ts#L233) の `validate`。`SENDER_NOT_ALLOWED` を返す | 外側の取引の送信者 |
| ブロック実行 | [`chain/execution/src/main.rs:123`](../chain/execution/src/main.rs#L123) の `eligible`。無効なら除外する | 外側の取引の送信者 |
| 代理送信の実行 | [`contracts/src/LedgerForwarder.sol:96`](../contracts/src/LedgerForwarder.sol#L96) の `_advance`。`SignerNotAllowed` で失敗する | 依頼に署名した顧客 |
| 資産の移転 | [`contracts/src/LedgerToken.sol:157`](../contracts/src/LedgerToken.sol#L157) の `_update`。[`contracts/src/KycRegistry.sol:239`](../contracts/src/KycRegistry.sol#L239) の `isHolder` を読み、`AccountNotEligible` で失敗する | 送り手と受け手 |

例外は[資産を動かさないキャンセル](../contracts/src/LedgerForwarder.sol#L77)である。宛先がゼロでガス指定もデータもなければ、登録済みの署名者は遮断後もハッシュを進められる。未登録のアドレスは使えない。

**テスト**　[`services/vasp/test/aml-rules.test.ts:4`](../services/vasp/test/aml-rules.test.ts#L4) は顧客からの入金に対するアラートの判定を、[`contracts/test/KycRegistry.t.sol:332`](../contracts/test/KycRegistry.t.sol#L332) は遮断された管理者による登録の拒否を確かめる。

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

![監査ツールが Sequencer の受付証とチェーンのコミット、ブロック内の取引位置を照合する](figures/audit-evidence.drawio.svg)

1. [`services/auditor/src/run.ts:332`](../services/auditor/src/run.ts#L332) の `run` は、[`services/auditor/src/run.ts:211`](../services/auditor/src/run.ts#L211) の `inspect` を起動する。定期検査は前回の続きから、再検査は最初から調べる。
2. `inspect` は [`services/auditor/src/sources.ts:136`](../services/auditor/src/sources.ts#L136) の `blocks` でブロック内の取引順を読む。Raft では [`services/auditor/src/sources.ts:69`](../services/auditor/src/sources.ts#L69) の `headerCommitment` が `ledgerAReceiptRange` と `extraData` から通番範囲と末尾ハッシュを取り出す。受付証は [`services/auditor/src/run.ts:43`](../services/auditor/src/run.ts#L43) の `scanReceipts` が Sequencer の `GET /v1/log/head` と `GET /v1/log` から集める。
3. `inspect` は両方を [`services/auditor/src/checks.ts:315`](../services/auditor/src/checks.ts#L315) の `audit` に渡す。`audit` は次の検査をして、違反を一覧にする。

   | 検査 | 関数 | 見つける違反 |
   | --- | --- | --- |
   | 受付証の署名と連鎖 | [`services/auditor/src/checks.ts:130`](../services/auditor/src/checks.ts#L130) の `checkReceipt` | 署名者が Genesis の `receiptSigner` と異なる、通番が飛んでいる、直前のハッシュとつながらない |
   | 取り込み順 | [`services/auditor/src/checks.ts:109`](../services/auditor/src/checks.ts#L109) の `orderViolation` | 通番が後の取引が、先の取引より前の位置に取り込まれている |
   | 取り込み状況 | [`services/auditor/src/checks.ts:222`](../services/auditor/src/checks.ts#L222) の `checkInclusion` | 期限までに取り込まれず、送信者の資格喪失や残高不足といった理由も確認できない |
   | 受付証の有無 | `audit` の本体 | チェーンのブロックにあるのに受付証がない取引 |
   | チェーンのコミット | `audit` の本体 | ブロックの処理範囲やヘッダーの末尾ハッシュが受付証の連鎖と合わない |

4. `inspect` は結果を [`services/auditor/src/db/store.ts:111`](../services/auditor/src/db/store.ts#L111) の `AuditStore.persist` に渡す。監査 DB には受付証と取り込み位置、違反の証拠、どこまで監査したかが残る。
5. 監査画面は `GET /v1/fifo/violations` を呼ぶ。ハンドラ（[`services/auditor/src/http.ts:44`](../services/auditor/src/http.ts#L44)）は [`services/auditor/src/db/store.ts:336`](../services/auditor/src/db/store.ts#L336) の `listViolations` で記録済みの違反を返す。

**テスト**　[`services/auditor/test/checks.test.ts:100`](../services/auditor/test/checks.test.ts#L100) では署名・通番・ハッシュ・順序の不整合を検出する。Raft の正常な記録は [`chain/scripts/test-raft.ts:197`](../chain/scripts/test-raft.ts#L197) で照合する。

### 代理送信依頼と受付証を照合する

[監査サービスの起動時](../services/auditor/src/index.ts#L47)に [auditIntents](../services/auditor/src/intents.ts#L24) が別のループを開始する。受付証だけでは、Gateway が依頼を受け取った後に取引を提出したかどうかは分からない。

1. [networkLog](../services/auditor/src/intents.ts#L67) が `ledgera_getIntentLog` で依頼ログと署名付きチェックポイントを取得する。署名を検証し、対象ブロックの `ledgera_getBatch` が返す確定記録と照合する。
2. `admitted` までの受付証から Gateway の生取引を集める。[IntentBook.replay](../packages/shared/src/intent-book.ts#L103) で依頼ログを再生し、`accepted` と受付証が通番で一対一に対応することを確かめる。
3. [local](../services/auditor/src/intents.ts#L157) が各 VASP の [GET /vasp/v1/audit/intents](../services/vasp/src/intents.ts#L305) から署名付き依頼を読み、再生した記録と突き合わせる。未解決の依頼は未受領（`NOT_ACKNOWLEDGED`）、未提出（`NOT_SUBMITTED`）、提出拒否（`DENIED`）に分け、監査側で検知してからの期限超過を `overdue` で示す。

[GET /v1/intents/summary](../services/auditor/src/intents.ts#L38) で直近の結果を確認できる。[Raft E2E](../chain/scripts/e2e-raft.ts#L461) は両 VASP の検査結果が `verified` になるまで待つ。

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

1. 追跡のハンドラは [`services/auditor/src/trace.ts:158`](../services/auditor/src/trace.ts#L158) の `readRegistry` で、Indexer からアドレスの登録情報（所属 VASP、状態、変更履歴）を取得する。同じアドレスの残高と移転履歴も Indexer から取得して返す。ここまでの情報に氏名は含まれない。
2. 開示請求のハンドラは監査者の管理者トークンを確かめる。`readRegistry` でアドレスの所属 VASP を調べ、[`services/auditor/src/trace.ts:162`](../services/auditor/src/trace.ts#L162) の `target` でその VASP の接続先を決める。`target` は、登録簿に載っている VASP の接続先と監査サービスの設定が一致することも確かめる。
3. ハンドラは VASP の `POST /vasp/v1/disclosure-requests` を呼ぶ。VASP 側のハンドラ（[`services/vasp/src/disclosures.ts:164`](../services/vasp/src/disclosures.ts#L164)）は [`services/vasp/src/disclosures.ts:81`](../services/vasp/src/disclosures.ts#L81) の `create` で請求を保存し、請求 ID を返す。監査側は自身の請求 ID を発行し、VASP 側の請求 ID と対応付けて DB に記録する。
4. VASP 管理者が管理画面で承認すると、承認のハンドラが [`services/vasp/src/disclosures.ts:113`](../services/vasp/src/disclosures.ts#L113) の `decide` を呼ぶ。`decide` はアドレスから顧客を検索し、その時点の氏名と顧客 ID を請求レコードに保存する。
5. 監査画面が結果を照会すると、照会のハンドラは VASP の `GET /vasp/v1/disclosure-requests/:id` を呼び直す。VASP 側のハンドラ（[`services/vasp/src/disclosures.ts:173`](../services/vasp/src/disclosures.ts#L173)）は [`services/vasp/src/disclosures.ts:93`](../services/vasp/src/disclosures.ts#L93) の `get` で請求を読む。承認済みなら、監査サービスは受け取った氏名を画面に返す。監査 DB に書き戻すのは請求の状態だけで、氏名は保存しない。

**テスト**　[`chain/scripts/e2e-raft.ts:475`](../chain/scripts/e2e-raft.ts#L475) でアドレスから送金を検索し、氏名が開示されていないことを確認する。[`chain/scripts/e2e-raft.ts:482`](../chain/scripts/e2e-raft.ts#L482) で開示を請求し、VASP B の承認後に氏名を照合する。

## 12. Sequencer の切替

- **きっかけ**　リーダーが停止するか、etcd の書き込み権を更新できなくなる。
- **エントリポイント**　全ノードで動く [`chain/execution/node.ts:11`](../chain/execution/node.ts#L11) の `startNode` と、内部の [`chain/execution/node.ts:41`](../chain/execution/node.ts#L41) の `run`。

```text
startNode → openSequencer → Journal.bind → sync
└─ run → Journal.elect                           chain/execution/raft.ts
   ├─ 待機中: sync(true) → Journal.replay
   ├─ 昇格時: sync() → Journal.replay            chain/execution/sequencer.ts
   │  ├─ 代理送信の監査記録 → IntentBook.replay
   │  ├─ 受付記録 → admit（署名を照合）
   │  └─ 確定記録 → seal（決定と実行結果を照合）
   └─ リーダー: /leader が 200 → 未処理分を seal
```

![書き込み権を持つノードだけが受付とブロック生成を担当する](figures/ha-topology.drawio.svg)

1. 起動時に [`chain/execution/sequencer.ts:136`](../chain/execution/sequencer.ts#L136) の `openSequencer` が Rust から保存済みの高さとハッシュを取得する。[`chain/execution/raft.ts:77`](../chain/execution/raft.ts#L77) の `bind` がチェーンと受付の初期ハッシュ、登録簿と代理送信の設定をクラスタと照合する。
2. [`chain/execution/raft.ts:53`](../chain/execution/raft.ts#L53) の `elect` は `/writer` が空か自分のときだけ 4 秒のリースで更新を試みる。`run` は約 1 秒ごとに更新を試み、ローカルでは更新開始から 3 秒を過ぎると書き込みを止める。実際の追記でも所有者を確認する。
3. [`chain/execution/sequencer.ts:649`](../chain/execution/sequencer.ts#L649) の `sync` は [`chain/execution/raft.ts:117`](../chain/execution/raft.ts#L117) の `replay` でまだ処理していないログを順に読む。待機中はローカル読み取りを許すが、昇格時は線形化可能な読み取りで追いついてから受付を始める。
4. 代理送信の監査記録があれば、`sync` は [IntentBook.replay](../packages/shared/src/intent-book.ts#L103) で依頼の状態を復元する。`accepted` には同じ通番の受付が 1 件、ほかのイベントには受付が 0 件であることを確認する。受付記録はフロー 7 の `admit` が署名を照合する。確定記録はフロー 8 の `seal` が保存済みのブロックか再実行結果と照合する。保存済み状態の復元には [`chain/execution/src/storage.rs:91`](../chain/execution/src/storage.rs#L91) の `Archive::load` を使う。記録が食い違えば停止する。
5. [`chain/compose/raft-haproxy.cfg:13`](../chain/compose/raft-haproxy.cfg#L13) のヘルスチェックを通ると、HAProxy が新リーダーに切り替わる。受付記録だけがあり確定記録に含まれない取引は、元の通番のまま次の候補になる。過半数を失うと新しいログには合意できない。

**テスト**　[`chain/scripts/bench-rpc.ts:71`](../chain/scripts/bench-rpc.ts#L71) は 3 台の切替と再起動、[`chain/scripts/bench-raft.ts:136`](../chain/scripts/bench-raft.ts#L136) は過半数喪失時に確定高が進まないことを確認する。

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

### 確定ブロックを取り込む

1. [`services/indexer/src/sync.ts:55`](../services/indexer/src/sync.ts#L55) の `run` は一定間隔で [`services/indexer/src/sync.ts:16`](../services/indexer/src/sync.ts#L16) の `sync` を呼ぶ。`sync` は DB にある最後のブロックを Sequencer のヘッダーと照合する。接続先の確定高が低い場合やハッシュが異なる場合は、その回の取り込みを中断する。保存済みのブロックに未作成の索引があれば、[backfill](../services/indexer/src/db/store.ts#L71) で補ってから先に進む。
2. [`services/indexer/src/rpc.ts:122`](../services/indexer/src/rpc.ts#L122) の `block` がブロックと実行レシートを取得する。取引の位置やハッシュ、ログの順番を照合し、`sync` が親ハッシュを確認する。1 回の同期で取り込むのは最大 32 ブロックである。
3. [`services/indexer/src/db/store.ts:132`](../services/indexer/src/db/store.ts#L132) の `append` は、ブロック、取引、イベントと確定高を同じ DB トランザクションで保存する。[indexDerived](../services/indexer/src/db/derived.ts#L185) は `Transfer` から残高履歴を、`Exchanged` から [GET /v1/swaps](../services/indexer/src/http.ts#L155) 用の索引を作る。保存後に [verifyBalances](../services/indexer/src/db/derived.ts#L344) で登録簿のバージョンや残高をチェーンと照合する。`finalizedBlock` は取り込み済みの確定高を示す。Ethereum への公開状況は参照しない。
4. 受付範囲の照会には [`services/indexer/src/rpc.ts:166`](../services/indexer/src/rpc.ts#L166) の `headerCommitments` が `ledgera_getReceiptCommitments` を使う。確定高と受付通番は別の単位である。

**テスト**　[`services/indexer/test/sync.test.ts:51`](../services/indexer/test/sync.test.ts#L51) は接続先と保存済みの履歴が食い違っても確定済みの記録を書き換えないことを、[`chain/scripts/test-raft.ts:197`](../chain/scripts/test-raft.ts#L197) はブロックと受付ハッシュが一致することを確かめる。

## 14. Ethereum への公開と再構築

- **きっかけ**　運営者が確定データを公開するか、第三者が公開済みのデータを検証する。どちらも通常のブロック生成とは別に実行する。
- **エントリポイント**　[`chain/execution/publication.ts:249`](../chain/execution/publication.ts#L249) の CLI。`publish` と `verify` の設定は[公開手順](architecture.md#ethereum-への公開と再構築)を参照。

```text
publish → publishOnce                             chain/execution/publication.ts
├─ scanL1 → decodeBatches
├─ getBatch → ledgera_getBatch → publication       chain/execution/sequencer.ts
└─ encodeBatch → 送信 → L1 の実行レシートを照合

verify → scanL1 → decodeBatches
└─ reconstruct → openSequencer → sync → IntentBook.replay / admit / seal
   └─ 公開ヘッダーと再実行したヘッダーを照合
```

1. [`chain/execution/publication.ts:180`](../chain/execution/publication.ts#L180) の `publishOnce` は L1 のチェーン ID と投稿者を確認する。[`chain/execution/publication.ts:145`](../chain/execution/publication.ts#L145) の `scanL1` が専用アドレスから自身への成功した取引を集め、[`chain/execution/publication.ts:51`](../chain/execution/publication.ts#L51) の `decodeBatches` が高さ・分割順と圧縮データのハッシュを検証する。
2. [`chain/execution/publication.ts:198`](../chain/execution/publication.ts#L198) の `getBatch` が RPC を通じて [`chain/execution/sequencer.ts:749`](../chain/execution/sequencer.ts#L749) の `publication` を呼ぶ。公開済み末尾があれば確定ハッシュを照合し、続く高さのヘッダー、確定記録、前回から増えた受付記録と代理送信の監査記録を取得する。受付記録の区切りは `through` ではなく `admitted` である。
3. [`chain/execution/publication.ts:32`](../chain/execution/publication.ts#L32) の `encodeBatch` が圧縮・分割する。投稿途中なら既存部分との一致を確かめて残りだけ送る。L1 の再編成で投稿が消えた場合も次回の走査で続きが決まる。
4. `verify` では分割途中のデータがないことを確認し、[`chain/execution/publication.ts:93`](../chain/execution/publication.ts#L93) の `reconstruct` が `accepted` の通番を使って監査記録と受付記録を組み合わせる。各ブロックの最後に確定記録を置き、etcd の代わりにこの列を `openSequencer` に渡す。フロー 12 の再生処理を通し、全ヘッダーを比較して末尾の高さ、ハッシュ、状態ルートを返す。

**テスト**　[`chain/scripts/test-raft.ts:225`](../chain/scripts/test-raft.ts#L225) の一時環境で Anvil への投稿、巻き戻し、再投稿、受付時刻の改ざん拒否を検査する。

## 取引がどの段階にあるかを調べる

| 確かめたいこと | 対応する関数 | 読み方 |
| --- | --- | --- |
| VASP が依頼を保存したか | [GET /v1/me/requests/:id](../services/vasp/src/http.ts#L260) | `requestId` で送金・交換の状態を確認する。交換は `submitted` だけでは受付済みかどうか分からない。`receiptSeq` が空なら次の行の RPC で照会する。 |
| 代理送信依頼がどこまで進んだか | [ledgera_getIntent](../chain/execution/rpc.ts#L255) | `intentHash` または `vaspId` と `requestId` の組で照会する。`ack` は受領、`result.kind` は `accepted`・`rejected`・`expired` のいずれか。`denied` は提出を拒否した記録で、再提出後も残り得る。 |
| Sequencer が受け付けたか | [`chain/execution/rpc.ts:60`](../chain/execution/rpc.ts#L60) の `proof` | `GET /v1/receipts/{hash}` の通番と署名を見る。`queued` は未処理、`forwarded` はブロックに収録済み。収録だけでは実行の成功は分からない。 |
| 受付後に除外されたか | [`chain/execution/sequencer.ts:556`](../chain/execution/sequencer.ts#L556) の `seal` | 受付証の `forwardStatus` が `rejected` なら `forwardError` を見る。実行レシートはない。 |
| 取引が確定して成功したか | [`chain/execution/rpc.ts:107`](../chain/execution/rpc.ts#L107) の `receipt` | `eth_getTransactionReceipt` の `status` は成功が `0x1`、失敗が `0x0`。`null` なら受付・除外の記録も調べる。 |
| VASP が着金を確認したか | [`services/vasp/src/transfers.ts:268`](../services/vasp/src/transfers.ts#L268) の `track` | 受取側の入金履歴で取引ハッシュと金額を確認する。 |
| 検索・監査が追いついたか | [`services/indexer/src/db/store.ts:132`](../services/indexer/src/db/store.ts#L132) の `append` と [`services/auditor/src/db/store.ts:111`](../services/auditor/src/db/store.ts#L111) の `persist` | Indexer の `GET /v1/status` と監査の `GET /v1/fifo/summary` の高さをレシートのブロック番号と比較する。 |
