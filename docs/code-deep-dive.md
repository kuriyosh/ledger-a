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

`services/vasp/src/http.ts:129` のような表記は、そのファイルの 129 行目へのリンクである。関数名を挙げるときは定義行に、HTTP ルートにはハンドラの登録行にリンクする。入力値の検証や型変換のような小さな共通関数は取り上げない。

各サービスは、[`docker-compose.raft.yml:45`](../docker-compose.raft.yml#L45) で指定する RPC に接続する。HAProxy がリーダーの Sequencer にリクエストを送る。

### 用語

| 用語 | 意味 |
| --- | --- |
| VASP | 顧客の口座と鍵を預かる事業者。VASP A と VASP B の 2 社がある。 |
| 代理送信 | VASP が顧客の署名付き依頼を外側の取引に包み、自社の代理送信鍵で署名してガス代を払う。 |
| Sequencer | 受付・順序決定・実行・確定を管理する。3 ノードのうち書き込めるのはリーダー 1 台。 |
| Raft ログ | etcd の過半数で複製した受付記録とブロックの確定記録。1 レコードに複数の受付を含められる。 |
| 受付証 | 通番などに Sequencer が署名した記録。実行が成功したかどうかは示さない。 |
| 実行レシート | ブロックに入った取引の成否・ガス使用量・イベントを示す Ethereum 形式の記録。 |
| ワーカー | HTTP の応答とは別に動くループ。DB の未完了処理を進める。 |

## リポジトリの地図

| 場所 | 担当する処理 |
| --- | --- |
| [apps/web](../apps/web) | 顧客・事業者・監査者の画面、各サービスへの HTTP 中継 |
| [services](../services) | VASP、コンソーシアム、Indexer、監査、発行体デモ |
| [contracts/src](../contracts/src) | 登録簿、トークン、代理送信、交換、トラベルルール |
| [packages](../packages) | ABI、配備設定、受付証と署名データの共通処理 |
| [chain/execution](../chain/execution) | Sequencer、etcd、RPC、Rust 実行プロセス、公開データの再構築 |
| [chain/scripts](../chain/scripts) | 初期化、配備、Raft の E2E、性能・障害試験 |

## 読む前に知っておくこと

### サービスごとの入口

アプリの起動ファイルは HTTP のルートとワーカーを組み立てる。Sequencer は各ノードで Rust の子プロセスも起動する。

| サービス | 起動ファイル | HTTP の受け口を定義する関数 | ワーカー |
| --- | --- | --- | --- |
| VASP | [`services/vasp/src/index.ts`](../services/vasp/src/index.ts) | [`services/vasp/src/http.ts:77`](../services/vasp/src/http.ts#L77) の `vaspApp`、[`services/vasp/src/disclosures.ts:153`](../services/vasp/src/disclosures.ts#L153) の `disclosureRoutes` | 登録・送金・AML の 3 本。[`services/vasp/src/index.ts:124`](../services/vasp/src/index.ts#L124) で開始 |
| Sequencer | [`chain/execution/node.ts:11`](../chain/execution/node.ts#L11) の `startNode` | [`chain/execution/rpc.ts:215`](../chain/execution/rpc.ts#L215) の `rpcServer` | リース更新・同期・ブロック生成。 [`chain/execution/node.ts:41`](../chain/execution/node.ts#L41) の `run` |
| コンソーシアム | [`services/consortium/src/index.ts`](../services/consortium/src/index.ts) | [`services/consortium/src/http.ts:37`](../services/consortium/src/http.ts#L37) の `consortiumApp` | Safe 操作の再開。[`services/consortium/src/index.ts:34`](../services/consortium/src/index.ts#L34) で開始 |
| demo-tools | [`services/demo-tools/src/index.ts`](../services/demo-tools/src/index.ts) | 同じファイルに直接定義 | なし |
| 監査 | [`services/auditor/src/index.ts`](../services/auditor/src/index.ts) | [`services/auditor/src/http.ts:25`](../services/auditor/src/http.ts#L25) の `auditorApp`、[`services/auditor/src/trace.ts:107`](../services/auditor/src/trace.ts#L107) の `traceRoutes` | 定期監査。[`services/auditor/src/index.ts:32`](../services/auditor/src/index.ts#L32) で開始 |
| Indexer | [`services/indexer/src/index.ts`](../services/indexer/src/index.ts) | [`services/indexer/src/http.ts:78`](../services/indexer/src/http.ts#L78) の `indexerRoutes` | 確定ブロックの同期。[`services/indexer/src/index.ts:80`](../services/indexer/src/index.ts#L80) で開始 |

### 画面からサービスまで

画面のボタンを押すと、ブラウザは [`apps/web/src/api.ts:12`](../apps/web/src/api.ts#L12) の `api` で `/api/<サービス名>/<パス>` を呼ぶ。Next.js 側では [`apps/web/app/api/[service]/[...segments]/route.ts:7`](../apps/web/app/api/%5Bservice%5D/%5B...segments%5D/route.ts#L7) の `handle` が受け取り、[`apps/web/src/api-proxy.ts:161`](../apps/web/src/api-proxy.ts#L161) の `proxyApi` を呼ぶ。`proxyApi` はサービス名・パス・HTTP メソッドを許可表と照合し、管理者向け API には管理者トークンを付けて、対象のサービスへ転送する。

この中継はすべての画面操作で同じなので、以降のフローでは、HTTP から始まる処理はサービスがリクエストを受け取ったところをエントリポイントとする。

### 署名済み取引を送る二つの経路

| 経路 | 呼び出し側の処理 | 使う場面 |
| --- | --- | --- |
| サービス自身が取引を組み立てる | [`packages/shared/src/sequencer.ts:74`](../packages/shared/src/sequencer.ts#L74) の `rawSequencer.submit` が保存済みの生取引を送る。 | KYC 登録、発行、振替、Safe の操作 |
| 顧客の依頼を代理送信する | [`services/vasp/src/index.ts:67`](../services/vasp/src/index.ts#L67) の `sequencer` は [`services/vasp/src/sequencer-relay.ts:120`](../services/vasp/src/sequencer-relay.ts#L120) の `sequencerRelay` で作る。VASP 自身が外側の取引を作る。 | 顧客の送金と交換 |

どちらも `POST /rpc` に `ledgera_sendRawTransaction` を送る。以降は[フロー 7](#7-sequencer-の受付)で合流する。送金や交換の HTTP ハンドラは依頼を保存した段階で応答するため、画面で受け付けた時点ではまだチェーンの通番がない。

## フローの一覧

| フロー | きっかけ | エントリポイント |
| --- | --- | --- |
| [1. 口座開設](#1-口座開設) | 顧客が口座開設を申し込む | VASP の `POST /v1/customers` |
| [2. KYC の承認とチェーンへの登録](#2-kyc-の承認とチェーンへの登録) | VASP 管理者が KYC を承認する | VASP の `POST /v1/admin/customers/:id/kyc/approve` |
| [3. tJPY の発行](#3-tjpy-の発行) | VASP 管理者が発行体に発行を依頼する | demo-tools の `POST /v1/treasury/:vasp/issue` |
| [4. 自己勘定から顧客への振替](#4-自己勘定から顧客への振替) | VASP 管理者が顧客に入金する | demo-tools の `POST /v1/treasury/:vasp/deposit` |
| [5. 送金](#5-送金) | 顧客が送金を依頼する | VASP の `POST /v1/me/transfers` と送金ワーカー |
| [6. tJPY と tUSD の交換](#6-tjpy-と-tusd-の交換) | 顧客が見積もりを取り、交換を依頼する | VASP の `POST /v1/me/swaps/quote`、`POST /v1/me/swaps` と送金ワーカー |
| [7. Sequencer の受付](#7-sequencer-の受付) | 各サービスが署名済み取引を送る | `POST /rpc` の `dispatch` |
| [8. ブロックの実行と確定](#8-ブロックの実行と確定) | リーダーが次のブロックを作る | `run` と `seal` |
| [9. AML アラートと口座遮断](#9-aml-アラートと口座遮断) | 入金を検知し、VASP 管理者が遮断を申請する | VASP の AML ワーカー、`POST /v1/admin/alerts/:id/request-freeze`、コンソーシアムの `POST /v1/proposals/:id/approve` |
| [10. 受付順の監査](#10-受付順の監査) | 一定間隔、または監査者の再検査 | 監査の定期ワーカーと `POST /v1/fifo/run` |
| [11. アドレスの追跡と氏名の開示請求](#11-アドレスの追跡と氏名の開示請求) | 監査者がアドレスを調べ、氏名の開示を求める | 監査の `GET /v1/trace/:address`、`POST /v1/disclosures` |
| [12. Sequencer の切替](#12-sequencer-の切替) | 受付リーダーのリースが切れる | `startNode` の `run` |
| [13. Indexer の取り込み](#13-indexer-の取り込み) | チェーンに新しいブロックができる | Indexer の同期ワーカー |
| [14. Ethereum への公開と再構築](#14-ethereum-への公開と再構築) | 投稿者または検証者がツールを実行する | `publication.ts publish` / `verify` |

## 1. 口座開設

- **きっかけ**　顧客がウォレット画面で口座開設フォームを送信する。画面は VASP の `POST /v1/customers` を呼ぶ。 [`apps/web/src/wallet.tsx:67`](../apps/web/src/wallet.tsx#L67)
- **エントリポイント**　[`services/vasp/src/http.ts:107`](../services/vasp/src/http.ts#L107) にある `POST /v1/customers` のハンドラ。

```text
POST /v1/customers              services/vasp/src/http.ts
└─ VaspStore.createCustomer     services/vasp/src/db/store.ts
```

1. ハンドラは氏名・生年月日・住所・メールアドレスの形式を検証し、[`services/vasp/src/db/store.ts:119`](../services/vasp/src/db/store.ts#L119) の `createCustomer` を呼ぶ。
2. `createCustomer` は顧客番号を採番し、VASP の DB に顧客を保存する。KYC の状態は `pending`（審査待ち）で始まる。同じメールアドレスが登録済みなら `CUSTOMER_EXISTS` を返す。

この時点では顧客のウォレットはなく、チェーンにも何も書かれていない。どちらもフロー 2 で作る。

## 2. KYC の承認とチェーンへの登録

- **きっかけ**　VASP 管理者が管理画面で顧客の KYC を承認する。画面は VASP の `POST /v1/admin/customers/:id/kyc/approve` を呼ぶ。 [`apps/web/src/management.tsx:132`](../apps/web/src/management.tsx#L132)
- **エントリポイント**　[`services/vasp/src/http.ts:182`](../services/vasp/src/http.ts#L182) にあるハンドラ。同じハンドラが登録（`register`）、停止（`suspend`）、再開（`reinstate`）を扱い、KYC の承認は `register` にあたる。

```text
POST /v1/admin/customers/:id/kyc/approve     services/vasp/src/http.ts
└─ customerService.mutate                     services/vasp/src/customers.ts
   ├─ VaspStore.prepareRegistry               services/vasp/src/db/store.ts
   │  ├─ create（顧客の鍵を生成）             services/vasp/src/wallet-vault.ts
   │  └─ registryChain.build                  services/vasp/src/chain.ts
   └─ processRequest                          services/vasp/src/customers.ts
      ├─ rawSequencer.submit ──HTTP──▶ Sequencer POST /rpc（フロー 7）
      │     └─ EVM: KycRegistry.registerAccount   contracts/src/KycRegistry.sol
      ├─ registryChain.wait                   services/vasp/src/chain.ts
      └─ VaspStore.settleRegistry             services/vasp/src/db/store.ts
```

1. ハンドラは顧客 ID と操作名 `register` を、[`services/vasp/src/customers.ts:89`](../services/vasp/src/customers.ts#L89) の `mutate` に渡す。`mutate` は登録簿への操作を 1 件ずつ順番に実行する。
2. `mutate` は [`services/vasp/src/db/store.ts:245`](../services/vasp/src/db/store.ts#L245) の `prepareRegistry` を呼ぶ。この関数はチェーンに送る取引を用意して DB に残す。同じ顧客に同じ操作の登録要求が残っていれば、新しく作らずにそれを返す。却下済みの顧客や、別の登録要求が処理中の場合はエラーにする。
3. 顧客にウォレットがなければ、`prepareRegistry` は [`services/vasp/src/wallet-vault.ts:17`](../services/vasp/src/wallet-vault.ts#L17) の `create` で顧客の鍵を生成し、アドレスと暗号化した秘密鍵を保存する。
4. 続いて `prepareRegistry` は、`mutate` から渡された署名用の関数を通じて [`services/vasp/src/chain.ts:91`](../services/vasp/src/chain.ts#L91) の `build` を呼ぶ。`build` は `KycRegistry.registerAccount(顧客アドレス, 種別, 有効期限)` を呼び出す取引を組み立て、VASP の管理者鍵で署名する。`prepareRegistry` は署名済み取引とそのハッシュを登録要求として保存する。
5. `mutate` は登録要求を [`services/vasp/src/customers.ts:35`](../services/vasp/src/customers.ts#L35) の `processRequest` に渡す。`processRequest` は取引がまだブロックに入っていないことを確かめ、[`packages/shared/src/sequencer.ts:74`](../packages/shared/src/sequencer.ts#L74) の `submit` で Sequencer の `POST /rpc` に送る。Sequencer 側の処理はフロー 7 に続く。
6. 取引がチェーンで実行されると、[`contracts/src/KycRegistry.sol:138`](../contracts/src/KycRegistry.sol#L138) の `registerAccount` が動く。送信者が有効な VASP の管理者であることを確かめ、顧客アドレスの所属 VASP・種別・状態（`ACTIVE`）・有効期限を登録簿に書き込む。
7. `processRequest` は [`services/vasp/src/chain.ts:208`](../services/vasp/src/chain.ts#L208) の `wait` でチェーンの実行結果を待ち、[`services/vasp/src/db/store.ts:324`](../services/vasp/src/db/store.ts#L324) の `settleRegistry` に渡す。成功していれば顧客を `approved` に更新し、登録取引のハッシュとブロック位置を保存する。
8. 結果を待ちきれなかった場合、ハンドラは `REGISTRY_PENDING` を返すが、登録要求は DB に残る。ワーカーである [`services/vasp/src/customers.ts:110`](../services/vasp/src/customers.ts#L110) の `poll` が 2 秒おきに [`services/vasp/src/customers.ts:103`](../services/vasp/src/customers.ts#L103) の `recover` を呼び、残っている登録要求から `processRequest` をやり直す。

**テスト**　応答待ちの状態から再開しても、同じアドレスと取引ハッシュで承認されることを確かめる。 [`services/vasp/test/kyc.integration.test.ts:23`](../services/vasp/test/kyc.integration.test.ts#L23)

## 3. tJPY の発行

- **きっかけ**　VASP 管理画面の「tJPY の発行と自己勘定」で発行額を入力する。画面は demo-tools の `POST /v1/treasury/:vasp/issue` を呼ぶ。 [`apps/web/src/demo-treasury.tsx:31`](../apps/web/src/demo-treasury.tsx#L31)
- **エントリポイント**　[`services/demo-tools/src/index.ts:74`](../services/demo-tools/src/index.ts#L74) にあるハンドラ。

```text
POST /v1/treasury/:vasp/issue          services/demo-tools/src/index.ts
└─ treasuryService.issue               services/demo-tools/src/treasury.ts
   ├─ 未登録なら管理者の署名で KycRegistry.registerAccount
   └─ mintService.submit               services/demo-tools/src/mint.ts
      ├─ 取引の準備: requireTreasury → mintChain.mint → mintChain.build
      └─ settle
         └─ rawSequencer.submit ──HTTP──▶ Sequencer POST /rpc（フロー 7）
               └─ EVM: LedgerToken.mint    contracts/src/LedgerToken.sol
```

1. ハンドラは VASP と金額、操作を識別するキー（`Idempotency-Key`）を確かめ、[`services/demo-tools/src/treasury.ts:237`](../services/demo-tools/src/treasury.ts#L237) の `issue` を呼ぶ。実際の処理は [`services/demo-tools/src/treasury.ts:82`](../services/demo-tools/src/treasury.ts#L82) にある。`issue` は、同じキーの操作が記録済みなら、新しく発行せずにその結果を返す。
2. `issue` は [`services/demo-tools/src/mint.ts:260`](../services/demo-tools/src/mint.ts#L260) の `submit` に、取引を準備する関数を渡す。この関数は、まず [`services/demo-tools/src/treasury.ts:67`](../services/demo-tools/src/treasury.ts#L67) の `requireTreasury` で、発行先の自己勘定が登録簿に登録され有効であることを確かめる。次に [`services/demo-tools/src/mint.ts:74`](../services/demo-tools/src/mint.ts#L74) の `mint` を呼ぶ。`mint` は `LedgerToken.mint(自己勘定, 金額)` の呼び出しを作り、[`services/demo-tools/src/mint.ts:84`](../services/demo-tools/src/mint.ts#L84) の `build` が発行体の鍵でチェーン上の取引に署名する。
3. `submit` は署名済み取引とハッシュをデモ用 DB に保存し、[`services/demo-tools/src/mint.ts:191`](../services/demo-tools/src/mint.ts#L191) の `settle` を呼ぶ。`settle` は [`packages/shared/src/sequencer.ts:74`](../packages/shared/src/sequencer.ts#L74) の `submit` で Sequencer の `POST /rpc` に送り（フロー 7）、チェーンの実行結果に応じて記録を `confirmed` か `failed` に更新する。
4. チェーンでは [`contracts/src/LedgerToken.sol:75`](../contracts/src/LedgerToken.sol#L75) の `mint` が動く。呼び出せるのは発行権限を持つアドレスだけである。残高を増やす前に、[`contracts/src/LedgerToken.sol:157`](../contracts/src/LedgerToken.sol#L157) の `_update` が発行先の保有資格を確かめる。

VASP A・B それぞれの自己勘定が登録簿に未登録のときは、`issue` が発行の前に `registerAccount` の取引を同じ経路で送る。

発行体画面は demo-tools の `GET /v1/issuer/overview` で結果を表示する。ハンドラ（[`services/demo-tools/src/index.ts:53`](../services/demo-tools/src/index.ts#L53)）は [`services/demo-tools/src/treasury.ts:171`](../services/demo-tools/src/treasury.ts#L171) の `issuerOverview` を呼び、同じブロック時点の総供給量と各 VASP の自己勘定残高をチェーンから読んで、DB の発行履歴と合わせて返す。

## 4. 自己勘定から顧客への振替

- **きっかけ**　VASP 管理者が管理画面で顧客への入金額を入力する。画面は demo-tools の `POST /v1/treasury/:vasp/deposit` を呼ぶ。 [`apps/web/src/management.tsx:145`](../apps/web/src/management.tsx#L145)
- **エントリポイント**　[`services/demo-tools/src/index.ts:92`](../services/demo-tools/src/index.ts#L92) にあるハンドラ。

```text
POST /v1/treasury/:vasp/deposit        services/demo-tools/src/index.ts
└─ treasuryService.deposit             services/demo-tools/src/treasury.ts
   └─ distribute                       services/demo-tools/src/treasury.ts
      └─ mintService.submit            services/demo-tools/src/mint.ts
         ├─ 取引の準備: requireTreasury → 自己勘定の鍵で依頼に署名 → mintChain.build
         └─ settle
            └─ rawSequencer.submit ──HTTP──▶ Sequencer POST /rpc（フロー 7）
                  └─ EVM: LedgerForwarder.execute → LedgerToken.transfer
```

1. ハンドラは [`services/demo-tools/src/treasury.ts:239`](../services/demo-tools/src/treasury.ts#L239) の `deposit` を呼び、`deposit` は [`services/demo-tools/src/treasury.ts:110`](../services/demo-tools/src/treasury.ts#L110) の `distribute` を呼ぶ。
2. `distribute` は、フロー 3 と同じ [`services/demo-tools/src/mint.ts:260`](../services/demo-tools/src/mint.ts#L260) の `submit` に、取引を準備する関数を渡す。この関数は、自己勘定が有効であること、入金先が自社の有効な顧客であること、自己勘定の tJPY 残高が足りることを確かめる。
3. 確認が済むと、同じ関数が「自己勘定から顧客へ tJPY を `transfer` する」という依頼を作り、自己勘定の鍵で署名する。この依頼を `LedgerForwarder.execute` に渡す外側の取引を、[`services/demo-tools/src/mint.ts:84`](../services/demo-tools/src/mint.ts#L84) の `build` が組み立てて署名する。
4. 保存、Sequencer への送信、結果の記録はフロー 3 の手順 3 と同じである。
5. チェーンでは [`contracts/src/LedgerForwarder.sol:20`](../contracts/src/LedgerForwarder.sol#L20) の `execute` が [`contracts/src/LedgerForwarder.sol:32`](../contracts/src/LedgerForwarder.sol#L32) の `_execute` を呼ぶ。`_execute` は依頼の署名者（自己勘定）が登録簿で有効であることを確かめ、署名者の名義でトークンの `transfer` を呼ぶ。トークン側では [`contracts/src/LedgerToken.sol:157`](../contracts/src/LedgerToken.sol#L157) の `_update` が、送り手と受け手の保有資格を確かめてから残高を移す。

**テスト**　[`chain/scripts/e2e-raft.ts:60`](../chain/scripts/e2e-raft.ts#L60) で両 VASP に発行し、同じキーで再送しても重複発行されないことを確かめる。[`chain/scripts/e2e-raft.ts:70`](../chain/scripts/e2e-raft.ts#L70) で自己勘定から顧客に振り替え、両方の残高を照合する。

## 5. 送金

- **きっかけ**　顧客がウォレット画面で宛先・通貨・金額を入力して送金する。画面は VASP の `POST /v1/me/transfers` を呼ぶ。 [`apps/web/src/wallet.tsx:200`](../apps/web/src/wallet.tsx#L200)
- **エントリポイント**　2 つある。
  - 受付: [`services/vasp/src/http.ts:129`](../services/vasp/src/http.ts#L129) にある `POST /v1/me/transfers` のハンドラ。
  - 受付後の処理: [`services/vasp/src/transfers.ts:301`](../services/vasp/src/transfers.ts#L301) にある送金ワーカーの `poll`。VASP の起動時に [`services/vasp/src/index.ts:124`](../services/vasp/src/index.ts#L124) で開始する。

HTTP のハンドラは送金を DB に保存して応答を返す。宛先の確認、トラベルルール、チェーンへの送信、結果の確認は、すべてワーカーが送金の「状態」を見ながら進める。

| 状態 | 意味 | 次に進める関数 |
| --- | --- | --- |
| `created` | 受け付けた直後 | `route` が宛先を確かめ、トラベルルールの要否を決める |
| `tr_pending` | 受取側 VASP の承認待ち | `travelRuleService.advance` |
| `tr_approved` | 受取側 VASP が承認した | `route` がチェーンへの送信に進む |
| `submitted` | Sequencer が受け付けた | `resolveInclusion` |
| `confirmed`、`failed` など | 完了 | なし |

```text
[HTTP] POST /v1/me/transfers                   services/vasp/src/http.ts
└─ transferService.create                       services/vasp/src/transfers.ts
   └─ TransferStore.create                      services/vasp/src/db/transfers.ts

[ワーカー] poll → sweep → route                 services/vasp/src/transfers.ts
├─ created
│  ├─ transferChain.recipient / needsTravelRule services/vasp/src/transfer-chain.ts
│  └─ travelRuleService.begin                   services/vasp/src/travel-rules.ts
├─ tr_pending
│  └─ travelRuleService.advance ──HTTP──▶ 受取側 VASP POST /vasp/v1/travel-rule/transfers
│        └─ 受取側: travelRuleService.receive、管理者の承認で decide
├─ created（承認が不要）または tr_approved
│  ├─ transferChain.plan → sign                 services/vasp/src/transfer-chain.ts
│  └─ sequencerRelay.forward → send → Sequencer POST /rpc（フロー 7）
│        └─ EVM: LedgerForwarder.execute → LedgerToken.transfer / transferWithTravelRule
└─ submitted
   └─ resolveInclusion → confirm                services/vasp/src/transfers.ts
```

![送金側と受取側の VASP の間を流れる電文と、チェーンに渡す署名付き承認](figures/travel-rule-data-flow.drawio.svg)

### 受付

1. ハンドラはログイン中の顧客を特定し、入力を検証して [`services/vasp/src/transfers.ts:320`](../services/vasp/src/transfers.ts#L320) の `create` を呼ぶ。
2. `create` は [`services/vasp/src/db/transfers.ts:121`](../services/vasp/src/db/transfers.ts#L121) の `TransferStore.create` を呼ぶ。顧客が KYC 承認済みであることと、同じウォレットで進行中の操作がないことを確かめ、送金を状態 `created` で保存する。ハンドラは HTTP 201 を返す。

### ワーカーが宛先を確かめる

3. `poll` は 2 秒おきに [`services/vasp/src/transfers.ts:276`](../services/vasp/src/transfers.ts#L276) の `sweep` を呼ぶ。`sweep` は未完了の送金を DB から取り出し、1 件ずつ [`services/vasp/src/transfers.ts:161`](../services/vasp/src/transfers.ts#L161) の `route` に渡す。`route` は送金の状態に応じて次の処理を選ぶ。
4. 状態が `created` のとき、`route` は [`services/vasp/src/transfer-chain.ts:104`](../services/vasp/src/transfer-chain.ts#L104) の `recipient` で、宛先が登録簿で保有資格を持つことと所属 VASP を調べる。資格がなければ送金を `failed` にする。
5. 続いて [`services/vasp/src/transfer-chain.ts:119`](../services/vasp/src/transfer-chain.ts#L119) の `needsTravelRule` を呼ぶ。この関数はチェーンの [`contracts/src/TravelRuleCompliance.sol:24`](../contracts/src/TravelRuleCompliance.sol#L24) にある `requiresTravelRule` を読む。送り手と受け手がどちらも顧客で、所属 VASP が異なるときに承認が必要になる。不要な場合は手順 11 に進む。

### トラベルルールの承認を得る（VASP をまたぐ送金のみ）

6. `route` は [`services/vasp/src/travel-rules.ts:251`](../services/vasp/src/travel-rules.ts#L251) の `begin` を呼ぶ。`begin` は送金人の氏名・生年月日・住所と受取人の氏名・アドレスを入れた電文を作り、ランダムな参照 ID を付ける。[`services/vasp/src/db/travel-rules.ts:169`](../services/vasp/src/db/travel-rules.ts#L169) の `TravelRuleStore.begin` が電文を保存し、送金を `tr_pending` にする。
7. 次の周回で `route` は [`services/vasp/src/travel-rules.ts:284`](../services/vasp/src/travel-rules.ts#L284) の `advance` を呼ぶ。`advance` は初回に、受取側 VASP の `POST /vasp/v1/travel-rule/transfers` へ電文を送る。2 回目以降は同じ参照 ID で承認結果を照会する。どちらのリクエストにも送付側 VASP の鍵で HTTP 署名を付ける。
8. 受取側 VASP では、[`services/vasp/src/http.ts:253`](../services/vasp/src/http.ts#L253) のハンドラが HTTP 署名を検証し、[`services/vasp/src/travel-rules.ts:178`](../services/vasp/src/travel-rules.ts#L178) の `receive` を呼ぶ。`receive` は受取人が自社の承認済み顧客であることを確かめ、電文の氏名と登録氏名を照合して、[`services/vasp/src/db/travel-rules.ts:87`](../services/vasp/src/db/travel-rules.ts#L87) の `inbox` で保存する。
9. 受取側 VASP の管理者が管理画面で承認すると、`POST /v1/admin/travel-rule/:refId/approve` のハンドラ（[`services/vasp/src/http.ts:302`](../services/vasp/src/http.ts#L302)）が [`services/vasp/src/travel-rules.ts:224`](../services/vasp/src/travel-rules.ts#L224) の `decide` を呼ぶ。`decide` は [`services/vasp/src/travel-rules.ts:82`](../services/vasp/src/travel-rules.ts#L82) の `proof` で「署名付き承認」を作る。これは参照 ID・当事者・通貨・金額・期限に、受取側 VASP のトラベルルール用の鍵で署名したものである。
10. 送付側の `advance` は、照会で受け取った署名付き承認を [`services/vasp/src/travel-rules.ts:95`](../services/vasp/src/travel-rules.ts#L95) の `approved` で検証する。署名者が登録簿に載っている受取側 VASP の鍵と一致すれば、[`services/vasp/src/db/travel-rules.ts:199`](../services/vasp/src/db/travel-rules.ts#L199) の `TravelRuleStore.advance` が送金を `tr_approved` にする。

### チェーンに送る

11. `route` は [`services/vasp/src/db/transfers.ts:201`](../services/vasp/src/db/transfers.ts#L201) の `signer` で、VASP が預かっている顧客の鍵を取り出す。状態が `tr_approved` のときは、[`services/vasp/src/travel-rules.ts:323`](../services/vasp/src/travel-rules.ts#L323) の `approval` で署名付き承認も取り出す。
12. `route` は [`services/vasp/src/transfer-chain.ts:127`](../services/vasp/src/transfer-chain.ts#L127) の `plan` を呼ぶ。`plan` は、署名付き承認があれば `transferWithTravelRule`、なければ通常の `transfer` を呼ぶ依頼を作る。[`services/vasp/src/transfer-chain.ts:53`](../services/vasp/src/transfer-chain.ts#L53) の `sign` が顧客の鍵でこの依頼に署名する。
13. `route` は署名済み依頼と検索を始める通番を保存する。再開時は [`services/vasp/src/sequencer-relay.ts:237`](../services/vasp/src/sequencer-relay.ts#L237) の `find` で既存の受付を探す。未送信なら [`services/vasp/src/sequencer-relay.ts:203`](../services/vasp/src/sequencer-relay.ts#L203) の `forward` が送信を直列化し、[`services/vasp/src/sequencer-relay.ts:132`](../services/vasp/src/sequencer-relay.ts#L132) の `send` が `eth_call` で試行する。代理口座の `pending` nonce を取得して署名し、フロー 7 に進む。受付証の取引ハッシュと通番を保存して `submitted` にする。
14. チェーンでは [`contracts/src/LedgerForwarder.sol:20`](../contracts/src/LedgerForwarder.sol#L20) の `execute` が、署名者である顧客が登録簿で有効であることを確かめ、顧客の名義でトークンを呼ぶ。VASP をまたぐ送金では [`contracts/src/LedgerToken.sol:60`](../contracts/src/LedgerToken.sol#L60) の `transferWithTravelRule` が、[`contracts/src/TravelRuleCompliance.sol:35`](../contracts/src/TravelRuleCompliance.sol#L35) の `consume` を呼ぶ。`consume` は承認の内容が実際の送金と一致すること、期限内であること、未使用であること、署名者が受取側 VASP の鍵であることを確かめる。その後 [`contracts/src/LedgerToken.sol:157`](../contracts/src/LedgerToken.sol#L157) の `_update` が保有資格と凍結を確かめて残高を移す。承認が必要な送金を通常の `transfer` で送ると、`_update` が `TravelRuleRequired` で取引を失敗させる。

### 結果を確かめる

15. 状態が `submitted` になると、`route` は [`services/vasp/src/transfers.ts:65`](../services/vasp/src/transfers.ts#L65) の `resolveInclusion` を呼ぶ。この関数は [`services/vasp/src/transfer-chain.ts:205`](../services/vasp/src/transfer-chain.ts#L205) の `execution` でチェーンの実行結果を読み、依頼が実行されて移転イベントが出ていれば、[`services/vasp/src/transfers.ts:79`](../services/vasp/src/transfers.ts#L79) の `confirm` で送金を `confirmed` にしてブロック位置を記録する。実行に失敗していれば `failed` にして理由を残す。
16. VASP をまたぐ送金では、送付側の [`services/vasp/src/travel-rules.ts:339`](../services/vasp/src/travel-rules.ts#L339) の `report` が、受取側 VASP に取引ハッシュを通知する。

### 受取側で入金を記録する

17. 受取側 VASP でも同じワーカーが動いている。`sweep` は最初に [`services/vasp/src/transfers.ts:245`](../services/vasp/src/transfers.ts#L245) の `track` を呼ぶ。`track` は新しいブロックごとに [`services/vasp/src/transfer-chain.ts:299`](../services/vasp/src/transfer-chain.ts#L299) の `events` で移転イベントを読み、[`services/vasp/src/db/transfers.ts:266`](../services/vasp/src/db/transfers.ts#L266) の `saveBlock` に渡す。`saveBlock` は宛先が自社顧客のイベントを入金として保存する。この入金はフロー 9 の AML 検知の対象になる。
18. `track` は確定ブロックを順番に読む。保存済みの確定高を下回る応答やハッシュの不一致を検出した場合は、送金・入金の履歴を巻き戻さずにその回の取り込みを中断する。

### 履歴を表示する

管理画面は VASP の `GET /v1/admin/transfers` を呼ぶ。ハンドラ（[`services/vasp/src/http.ts:164`](../services/vasp/src/http.ts#L164)）は [`services/vasp/src/transfers.ts:339`](../services/vasp/src/transfers.ts#L339) の `history` を呼び、`history` は [`services/vasp/src/db/transfers.ts:171`](../services/vasp/src/db/transfers.ts#L171) の `TransferStore.history` で自社の DB から送金と入金の明細を読む。

**テスト**　[`chain/scripts/e2e-raft.ts:89`](../chain/scripts/e2e-raft.ts#L89) の `status` で送金の状態を追い、承認後に残高と監査を確認する。履歴のページ送りと確定済みの登録情報との不一致の検出は [`services/vasp/test/transfers.integration.test.ts:15`](../services/vasp/test/transfers.integration.test.ts#L15) を参照。

## 6. tJPY と tUSD の交換

- **きっかけ**　顧客がウォレット画面で見積もりを取り、その見積もりで交換を実行する。画面は VASP の `POST /v1/me/swaps/quote` と `POST /v1/me/swaps` を順に呼ぶ。 [`apps/web/src/wallet.tsx:289`](../apps/web/src/wallet.tsx#L289) · [`apps/web/src/wallet.tsx:305`](../apps/web/src/wallet.tsx#L305)
- **エントリポイント**　3 つある。
  - 見積もり: [`services/vasp/src/http.ts:190`](../services/vasp/src/http.ts#L190) にある `POST /v1/me/swaps/quote` のハンドラ。
  - 交換の依頼: [`services/vasp/src/http.ts:207`](../services/vasp/src/http.ts#L207) にある `POST /v1/me/swaps` のハンドラ。
  - 依頼後の処理: フロー 5 と同じ送金ワーカーの `poll`。送金の処理を終えてから [`services/vasp/src/swaps.ts:188`](../services/vasp/src/swaps.ts#L188) の `sweep` を呼ぶ。

標準構成ではマーケットメイカーを起動しない。以下は、VASP B が交換用の残高を持ち、見積もりに署名する場合の処理である。検証方法は[交換を試す場合](demo.md#交換を試す場合)を参照。

```text
[HTTP] POST /v1/me/swaps/quote                 services/vasp/src/http.ts
└─ quoteService.acquire                         services/vasp/src/quotes.ts
   ├─ ──HTTP──▶ VASP B POST /vasp/v1/rfq/quotes
   │     └─ quoteService.issue                  services/vasp/src/quotes.ts
   └─ SwapStore.quote                           services/vasp/src/db/swaps.ts

[HTTP] POST /v1/me/swaps                        services/vasp/src/http.ts
└─ swapService.submit                           services/vasp/src/swaps.ts
   └─ SwapStore.submit                          services/vasp/src/db/swaps.ts

[ワーカー] poll → swapService.sweep → process   services/vasp/src/swaps.ts
├─ 未送信
│  ├─ swapChain.plan                            services/vasp/src/swap-chain.ts
│  └─ sequencerRelay.forward → send → Sequencer POST /rpc（フロー 7）
│        └─ EVM: LedgerForwarder.executeAll → LedgerToken.approve、AtomicSwap.fill
└─ 送信済み
   └─ settle → swapChain.receipt → confirm      services/vasp/src/swaps.ts
```

![AtomicSwap が tJPY と tUSD を同じ取引で移転する](figures/atomic-swap.drawio.svg)

### 見積もりを取る

1. 見積もりのハンドラは、顧客が承認済みのウォレットを持つことを確かめ、[`services/vasp/src/quotes.ts:134`](../services/vasp/src/quotes.ts#L134) の `acquire` を呼ぶ。`acquire` は、交換の相手方である VASP B が登録簿で有効であることを確かめ、VASP B の `POST /vasp/v1/rfq/quotes` に HTTP 署名付きで問い合わせる。
2. VASP B では、[`services/vasp/src/http.ts:235`](../services/vasp/src/http.ts#L235) のハンドラが [`services/vasp/src/quotes.ts:80`](../services/vasp/src/quotes.ts#L80) の `issue` を呼ぶ。`issue` は、依頼者のアドレスが問い合わせ元の VASP に所属し、保有資格を持つことを確かめる。続いてレートから金額を計算する。見積もり（双方のアドレス、2 つの通貨と金額、期限）に自己勘定の鍵で署名して返す。
3. VASP A の `acquire` は、返ってきた見積もりが依頼と一致することと、署名者が VASP B の自己勘定であることを検証する。[`services/vasp/src/db/swaps.ts:64`](../services/vasp/src/db/swaps.ts#L64) の `SwapStore.quote` で保存し、見積もり ID を顧客に返す。

### 交換を依頼する

4. 交換のハンドラは見積もり ID を [`services/vasp/src/swaps.ts:179`](../services/vasp/src/swaps.ts#L179) の `submit` に渡す。`submit` は [`services/vasp/src/db/swaps.ts:108`](../services/vasp/src/db/swaps.ts#L108) の `SwapStore.submit` を呼ぶ。見積もりが期限内で、同じウォレットに進行中の操作がなければ、状態を `submitted` にする。ハンドラは HTTP 201 を返す。

### ワーカーがチェーンに送る

5. 送金ワーカーの `poll` は `sweep` を呼び、`sweep` は未完了の交換を 1 件ずつ [`services/vasp/src/swaps.ts:117`](../services/vasp/src/swaps.ts#L117) の `process` に渡す。
6. まだ Sequencer に送っていない交換では、`process` が [`services/vasp/src/swap-chain.ts:33`](../services/vasp/src/swap-chain.ts#L33) の `plan` を呼ぶ。`plan` は 2 件の依頼を作り、顧客の鍵で署名する。1 件目は、顧客が渡す通貨を `AtomicSwap` が引き出せるようにする `approve`。2 件目は、見積もりと VASP B の署名を渡す `AtomicSwap.fill` である。
7. `process` は 2 件の依頼を DB に保存し、フロー 5 と同じ代理送信処理に渡す。Raft 用の [`services/vasp/src/sequencer-relay.ts:132`](../services/vasp/src/sequencer-relay.ts#L132) の `send` は、2 件を `LedgerForwarder.executeAll` の呼び出し 1 回にまとめる。
8. チェーンでは [`contracts/src/LedgerForwarder.sol:25`](../contracts/src/LedgerForwarder.sol#L25) の `executeAll` が、`approve`、`fill` の順に実行する。[`contracts/src/AtomicSwap.sol:29`](../contracts/src/AtomicSwap.sol#L29) の `fill` は、呼び出し元が見積もりの依頼者であること、期限内であること、見積もりが未使用であること、VASP B の署名が正しいことを確かめる。その後、顧客から VASP B へ、VASP B から顧客へと 2 つの通貨を移す。どこかで失敗すると取引全体が取り消されるので、片方の通貨だけが移ることはない。

### 結果を確かめる

9. 送信済みの交換では、`process` は [`services/vasp/src/swaps.ts:41`](../services/vasp/src/swaps.ts#L41) の `settle` を呼ぶ。`settle` は [`services/vasp/src/swap-chain.ts:73`](../services/vasp/src/swap-chain.ts#L73) の `receipt` でチェーンの実行結果を読み、見積もりに対応する `Filled` イベントがあれば、[`services/vasp/src/swaps.ts:56`](../services/vasp/src/swaps.ts#L56) の `confirm` で状態を `confirmed` にする。

**テスト**　[`contracts/test/AtomicSwap.t.sol:156`](../contracts/test/AtomicSwap.t.sol#L156) は `approve` と `fill` がまとめて成功することを、[`contracts/test/AtomicSwap.t.sol:97`](../contracts/test/AtomicSwap.t.sol#L97) は期限切れの見積もりを拒否することを確かめる。

## 7. Sequencer の受付

- **きっかけ**　VASP などが署名済み取引を送信する。標準の `eth_sendRawTransaction` でも同じ受付を通る。
- **エントリポイント**　[`chain/execution/rpc.ts:215`](../chain/execution/rpc.ts#L215) の `rpcServer`。単独の要求は [`chain/execution/rpc.ts:216`](../chain/execution/rpc.ts#L216) の `dispatch` に入る。

```text
POST /rpc → dispatch                            chain/execution/rpc.ts
└─ node.batch → ordered → admit                chain/execution/sequencer.ts
   ├─ validate → account → Read → State::query → eligible
   ├─ signReceipt → hashReceiptEntry           packages/shared/src/receipt.ts
   ├─ Journal.append → etcd kv/txn             chain/execution/raft.ts
   └─ 受付を索引に登録 → RPC で応答
```

1. `dispatch` は書き込み権を確かめる。通常の送信と、署名済み取引をまとめたバッチは [`chain/execution/sequencer.ts:441`](../chain/execution/sequencer.ts#L441) の `ordered` でブロック生成や同期と直列化する。
2. [`chain/execution/sequencer.ts:245`](../chain/execution/sequencer.ts#L245) の `admit` は入力ごとに [`chain/execution/sequencer.ts:168`](../chain/execution/sequencer.ts#L168) の `validate` を呼ぶ。署名から外側の送信者を復元し、チェーン ID、重複、許可リスト、ガス、nonce を検査する。先に受け付けた未処理分のガス代上限と送金額も予約する。
3. [`chain/execution/sequencer.ts:159`](../chain/execution/sequencer.ts#L159) の `account` から Rust の [`chain/execution/src/main.rs:165`](../chain/execution/src/main.rs#L165) の `State::query` に問い合わせる。確定状態で KYC や残高の条件を満たさない入力には、通番を割り当てない。
4. `admit` は直前のハッシュと次の通番を使い、[`packages/shared/src/receipt.ts:57`](../packages/shared/src/receipt.ts#L57) の `signReceipt` で署名する。[`packages/shared/src/receipt.ts:49`](../packages/shared/src/receipt.ts#L49) の `hashReceiptEntry` が次の受付の `prevHash` を決める。最初の値は [`packages/shared/src/receipt.ts:40`](../packages/shared/src/receipt.ts#L40) の `receiptGenesisHash` から得る。
5. [`chain/execution/raft.ts:93`](../chain/execution/raft.ts#L93) の `Journal.append` が書き込み権とログ位置を検査し、受付記録を etcd に書く。成功後に `admit` は通番・ハッシュ・予約額の索引を更新する。標準 RPC は取引ハッシュだけを返し、独自 RPC は [`chain/execution/rpc.ts:59`](../chain/execution/rpc.ts#L59) の `proof` が作る受付証も返す。

**テスト**　[`chain/scripts/test-raft.ts:33`](../chain/scripts/test-raft.ts#L33) の一時クラスタで代理送信と受付証の検索を確かめる。取引ハッシュが返っても、実行の成否は次のフローで決まる。

## 8. ブロックの実行と確定

- **きっかけ**　書き込み権を持つノードで、現在の秒が直前の確定ブロックの時刻を超える。
- **エントリポイント**　[`chain/execution/node.ts:41`](../chain/execution/node.ts#L41) の `run` と、[`chain/execution/sequencer.ts:310`](../chain/execution/sequencer.ts#L310) の `seal`。Rust 側は [`chain/execution/src/main.rs:335`](../chain/execution/src/main.rs#L335) の `main` が入力を読む。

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

1. `seal` は未処理の先頭から最大 200 件を取り出す。次の 1 件で宣言ガスの合計が上限を超えるなら、そこで区切る。処理範囲の末尾ハッシュと生取引を `Propose` で渡す。
2. `main` は確定状態を複製し、[`chain/execution/src/main.rs:238`](../chain/execution/src/main.rs#L238) の `State::execute` を呼ぶ。各取引の直前に [`chain/execution/src/main.rs:118`](../chain/execution/src/main.rs#L118) の `eligible` が [`contracts/src/libraries/RegistryLayout.sol:12`](../contracts/src/libraries/RegistryLayout.sol#L12) の `Layout` に従ってストレージを読む。同じブロック内で先に適用した遮断も見える。
3. 無効な取引は `excluded` に理由を記録して除く。EVM で Revert した取引は失敗レシートを作る。`State::execute` は取引とレシートのルートに加え、[`chain/execution/src/main.rs:81`](../chain/execution/src/main.rs#L81) の `state_root` で実行後の状態ルートを計算する。
4. `seal` は親ハッシュ、`extraData`、除外を除いた取引列の一致を確認し、`Journal.append` でブロックハッシュ、結果のダイジェスト、時刻、処理済み通番を確定記録にする。ここまで仮状態を確定結果としては返さない。
5. `Commit` で仮状態のハッシュを再確認する。[`chain/execution/src/storage.rs:41`](../chain/execution/src/storage.rs#L41) の `Archive::save` が MDBX に保存し、`main` が状態を切り替える。最後に `seal` が実行位置と除外理由を登録し、予約額を解放して処理済み通番を進める。

**テスト**　[`chain/scripts/test-raft.ts:197`](../chain/scripts/test-raft.ts#L197) はガス上限による繰り越し、無効取引の除外と nonce の再利用、100 ブロックをまたぐ再起動と履歴照会を確認する。

## 9. AML アラートと口座遮断

- **きっかけ**　3 段階ある。VASP が顧客への入金を検知する。VASP 管理者がアラートを見て遮断を申請する。コンソーシアムの構成員 3 人のうち 2 人が承認し、実行する。
- **エントリポイント**　段階ごとに 1 つある。
  - 検知: [`services/vasp/src/alerts.ts:259`](../services/vasp/src/alerts.ts#L259) にある AML ワーカーの `poll`。VASP の起動時に [`services/vasp/src/index.ts:124`](../services/vasp/src/index.ts#L124) で開始する。
  - 申請: [`services/vasp/src/http.ts:316`](../services/vasp/src/http.ts#L316) にある `POST /v1/admin/alerts/:id/request-freeze` のハンドラ。画面側は [`apps/web/src/management.tsx:573`](../apps/web/src/management.tsx#L573)。
  - 承認と実行: [`services/consortium/src/http.ts:96`](../services/consortium/src/http.ts#L96) にある `POST /v1/proposals/:id/approve` と `/execute` のハンドラ。画面側は [`apps/web/src/management.tsx:811`](../apps/web/src/management.tsx#L811)。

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
2. `evaluate` は入金ごとに [`services/vasp/src/aml-rules.ts:31`](../services/vasp/src/aml-rules.ts#L31) の `amlFindings` を呼ぶ。送り手が顧客のとき、金額がしきい値以上なら `LARGE_AMOUNT`、受取人の氏名が監視リストにあれば `WATCHLIST` と判定する。該当した入金はアラートとして保存し、管理画面に表示する。

### VASP が遮断を申請する

3. 申請のハンドラは [`services/vasp/src/alerts.ts:254`](../services/vasp/src/alerts.ts#L254) の `freeze` を呼ぶ。`freeze` は申請の理由 ID をアラートに記録し、[`services/vasp/src/alerts.ts:170`](../services/vasp/src/alerts.ts#L170) の `synchronize` を経て [`services/vasp/src/alerts.ts:123`](../services/vasp/src/alerts.ts#L123) の `connect` を呼ぶ。
4. `connect` は、同じ申請がコンソーシアムに登録済みでないことを確かめ、コンソーシアムの `POST /v1/proposals` に `BLOCK_ACCOUNT`（口座の遮断）を申請する。リクエストには VASP の鍵で HTTP 署名を付ける。
5. コンソーシアムでは、[`services/consortium/src/http.ts:48`](../services/consortium/src/http.ts#L48) のハンドラが HTTP 署名を検証し、[`services/consortium/src/service.ts:396`](../services/consortium/src/service.ts#L396) の `create` を呼ぶ。`create` は [`services/consortium/src/proposals.ts:87`](../services/consortium/src/proposals.ts#L87) の `proposalCall` で `KycRegistry.blockAccount(アドレス, 理由 ID)` の呼び出しデータを作る。[`services/consortium/src/safe.ts:209`](../services/consortium/src/safe.ts#L209) の `identify` が、この呼び出しを `ConsortiumSafe` から実行するときの取引ハッシュを求める。`create` は申請を DB に保存する。VASP は、返ってきた申請 ID をアラートに記録する。

### 構成員が承認し、実行する

6. 承認と実行は別々の HTTP リクエストである。ハンドラは [`services/consortium/src/service.ts:427`](../services/consortium/src/service.ts#L427) の `approve` か [`services/consortium/src/service.ts:429`](../services/consortium/src/service.ts#L429) の `execute` を呼び、どちらも [`services/consortium/src/service.ts:239`](../services/consortium/src/service.ts#L239) の `mutate` に進む。
7. 承認のとき、`mutate` は [`services/consortium/src/safe.ts:391`](../services/consortium/src/safe.ts#L391) の `approve` を呼ぶ。`approve` は、Safe の `approveHash` を呼ぶ取引に構成員の鍵で署名する。実行のとき、`mutate` は必要な人数（3 人中 2 人）の承認がチェーンに記録されていることを確かめ、[`services/consortium/src/safe.ts:398`](../services/consortium/src/safe.ts#L398) の `execute` を呼ぶ。`execute` は、Safe の `execTransaction` を呼ぶ取引に署名する。
8. `mutate` は署名済み取引を DB に保存し、[`services/consortium/src/service.ts:229`](../services/consortium/src/service.ts#L229) の `deliver` を呼ぶ。`deliver` は [`services/consortium/src/service.ts:169`](../services/consortium/src/service.ts#L169) の `reconcile` に進み、[`packages/shared/src/sequencer.ts:74`](../packages/shared/src/sequencer.ts#L74) の `submit` で Sequencer の `POST /rpc` に送る（フロー 7）。結果を待ちきれなかった操作は、ワーカーである [`services/consortium/src/service.ts:452`](../services/consortium/src/service.ts#L452) の `poll` がやり直す。
9. 実行の取引がチェーンに入ると、Safe が [`contracts/src/KycRegistry.sol:105`](../contracts/src/KycRegistry.sol#L105) の `blockAccount` を呼ぶ。呼び出せるのはコンソーシアムの Safe だけである。`blockAccount` は [`contracts/src/KycRegistry.sol:322`](../contracts/src/KycRegistry.sol#L322) の `_changeAccount` を通して、登録簿の状態を `BLOCKED` に書き換える。
10. VASP の AML ワーカーは [`services/vasp/src/alerts.ts:231`](../services/vasp/src/alerts.ts#L231) の `scanProposals` で申請の状態を照会する。申請が実行済みで、登録簿でも遮断されていれば、アラートを `frozen` にする。

### 遮断した口座の取引が拒否される箇所

登録簿の状態が `BLOCKED` になると、その口座に関わる取引は次の箇所で拒否される。未登録のアドレスも同じ箇所で拒否される。

| 箇所 | 検査する関数 | 検査の対象 |
| --- | --- | --- |
| Sequencer の受付 | [`chain/execution/sequencer.ts:168`](../chain/execution/sequencer.ts#L168) の `validate`。`SENDER_NOT_ALLOWED` を返す | 外側の取引の送信者 |
| ブロック実行 | [`chain/execution/src/main.rs:118`](../chain/execution/src/main.rs#L118) の `eligible`。無効なら除外する | 外側の取引の送信者 |
| 代理送信の実行 | [`contracts/src/LedgerForwarder.sol:32`](../contracts/src/LedgerForwarder.sol#L32) の `_execute`。`SignerNotAllowed` で失敗する | 依頼に署名した顧客 |
| 資産の移転 | [`contracts/src/LedgerToken.sol:157`](../contracts/src/LedgerToken.sol#L157) の `_update`。[`contracts/src/KycRegistry.sol:203`](../contracts/src/KycRegistry.sol#L203) の `isHolder` を読み、`AccountNotEligible` で失敗する | 送り手と受け手 |

顧客の送金は代理送信なので、チェーン上の取引の送信者は代理送信アカウントになる。そのため、顧客本人の資格は `LedgerForwarder` と `LedgerToken` が検査する。

**テスト**　[`services/vasp/test/aml-rules.test.ts:4`](../services/vasp/test/aml-rules.test.ts#L4) は顧客からの入金に対するアラートの判定を、[`contracts/test/KycRegistry.t.sol:313`](../contracts/test/KycRegistry.t.sol#L313) は遮断された管理者による登録の拒否を確かめる。

## 10. 受付順の監査

- **きっかけ**　監査サービスが一定間隔で自動的に検査する。監査者が画面で再検査を指示することもできる。 [`apps/web/src/auditor.tsx:149`](../apps/web/src/auditor.tsx#L149)
- **エントリポイント**　2 つある。どちらも同じ `run` を呼ぶ。
  - 定期検査: [`services/auditor/src/run.ts:350`](../services/auditor/src/run.ts#L350) にあるワーカーの `poll`。起動時に [`services/auditor/src/index.ts:32`](../services/auditor/src/index.ts#L32) で開始する。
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

**テスト**　[`services/auditor/test/checks.test.ts:100`](../services/auditor/test/checks.test.ts#L100) では署名・通番・ハッシュ・順序の不整合を検出する。Raft の正常な記録は [`chain/scripts/test-raft.ts:33`](../chain/scripts/test-raft.ts#L33) で照合する。

## 11. アドレスの追跡と氏名の開示請求

- **きっかけ**　監査者が監査画面でアドレスを調べ、必要なら所属 VASP に氏名の開示を請求する。VASP 管理者が請求を承認すると、監査者に氏名が見える。 [`apps/web/src/auditor.tsx:300`](../apps/web/src/auditor.tsx#L300) · [`apps/web/src/auditor.tsx:313`](../apps/web/src/auditor.tsx#L313) · [`apps/web/src/management.tsx:662`](../apps/web/src/management.tsx#L662)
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
3. ハンドラは VASP の `POST /vasp/v1/disclosure-requests` を呼ぶ。VASP 側のハンドラ（[`services/vasp/src/disclosures.ts:164`](../services/vasp/src/disclosures.ts#L164)）は [`services/vasp/src/disclosures.ts:81`](../services/vasp/src/disclosures.ts#L81) の `create` で請求を保存し、請求 ID を返す。監査側は、その ID を自分の DB に記録する。
4. VASP 管理者が管理画面で承認すると、承認のハンドラが [`services/vasp/src/disclosures.ts:113`](../services/vasp/src/disclosures.ts#L113) の `decide` を呼ぶ。`decide` はアドレスから顧客を検索し、その時点の氏名と顧客 ID を請求レコードに保存する。
5. 監査画面が結果を照会すると、照会のハンドラは VASP の `GET /vasp/v1/disclosure-requests/:id` を呼び直す。VASP 側のハンドラ（[`services/vasp/src/disclosures.ts:173`](../services/vasp/src/disclosures.ts#L173)）は [`services/vasp/src/disclosures.ts:93`](../services/vasp/src/disclosures.ts#L93) の `get` で請求を読む。承認済みなら、監査サービスは受け取った氏名を画面に返す。監査 DB に書き戻すのは請求の状態だけで、氏名は保存しない。

**テスト**　[`chain/scripts/e2e-raft.ts:147`](../chain/scripts/e2e-raft.ts#L147) でアドレスから送金を検索し、氏名が開示されていないことを確認する。[`chain/scripts/e2e-raft.ts:154`](../chain/scripts/e2e-raft.ts#L154) で開示を請求し、VASP B の承認後に氏名を照合する。

## 12. Sequencer の切替

- **きっかけ**　リーダーが停止するか、etcd の書き込み権を更新できなくなる。
- **エントリポイント**　全ノードで動く [`chain/execution/node.ts:11`](../chain/execution/node.ts#L11) の `startNode` と、内部の [`chain/execution/node.ts:41`](../chain/execution/node.ts#L41) の `run`。

```text
startNode → openSequencer → Journal.bind → sync
└─ run → Journal.elect                           chain/execution/raft.ts
   ├─ 待機中: sync(true) → Journal.replay
   ├─ 昇格時: sync() → Journal.replay            chain/execution/sequencer.ts
   │  ├─ 受付記録 → admit（署名を照合）
   │  └─ 確定記録 → seal（決定と実行結果を照合）
   └─ リーダー: /leader が 200 → 未処理分を seal
```

![書き込み権を持つノードだけが受付とブロック生成を担当する](figures/ha-topology.drawio.svg)

1. 起動時に [`chain/execution/sequencer.ts:111`](../chain/execution/sequencer.ts#L111) の `openSequencer` が Rust から保存済みの高さとハッシュを取得する。[`chain/execution/raft.ts:77`](../chain/execution/raft.ts#L77) の `bind` がチェーンと受付の初期ハッシュ、登録簿の設定をクラスタと照合する。
2. [`chain/execution/raft.ts:53`](../chain/execution/raft.ts#L53) の `elect` は `/writer` が空か自分のときだけ 4 秒のリースで更新を試みる。`run` は約 1 秒ごとに更新を試み、ローカルでは更新開始から 3 秒を過ぎると書き込みを止める。実際の追記でも所有者を確認する。
3. [`chain/execution/sequencer.ts:393`](../chain/execution/sequencer.ts#L393) の `sync` は [`chain/execution/raft.ts:117`](../chain/execution/raft.ts#L117) の `replay` でまだ処理していないログを順に読む。待機中はローカル読み取りを許すが、昇格時は線形化可能な読み取りで追いついてから受付を始める。
4. 受付記録はフロー 7 の `admit` が署名を照合する。確定記録はフロー 8 の `seal` が保存済みのブロックか再実行結果と照合する。保存済み状態の復元には [`chain/execution/src/storage.rs:91`](../chain/execution/src/storage.rs#L91) の `Archive::load` を使う。記録が食い違えば停止する。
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
   └─ indexDerived                              services/indexer/src/db/derived.ts
```

### 確定ブロックを取り込む

1. [`services/indexer/src/sync.ts:55`](../services/indexer/src/sync.ts#L55) の `run` は一定間隔で [`services/indexer/src/sync.ts:16`](../services/indexer/src/sync.ts#L16) の `sync` を呼ぶ。`sync` は DB にある最後のブロックを Sequencer のヘッダーと照合する。接続先の確定高が低い場合やハッシュが異なる場合は、その回の取り込みを中断する。
2. [`services/indexer/src/rpc.ts:122`](../services/indexer/src/rpc.ts#L122) の `block` がブロックと実行レシートを取得する。取引の位置やハッシュ、ログの順番を照合し、`sync` が親ハッシュを確認する。1 回の同期で取り込むのは最大 32 ブロックである。
3. [`services/indexer/src/db/store.ts:132`](../services/indexer/src/db/store.ts#L132) の `append` は、ブロック、取引、イベントと確定高を同じ DB トランザクションで保存する。イベントから登録状態や残高の履歴も作る。`finalizedBlock` は取り込み済みの確定高を示す。Ethereum への公開状況は参照しない。
4. 受付範囲の照会には [`services/indexer/src/rpc.ts:166`](../services/indexer/src/rpc.ts#L166) の `headerCommitments` が `ledgera_getReceiptCommitments` を使う。確定高と受付通番は別の単位である。

**テスト**　[`services/indexer/test/sync.test.ts:51`](../services/indexer/test/sync.test.ts#L51) は接続先と保存済みの履歴が食い違っても確定済みの記録を書き換えないことを、[`chain/scripts/test-raft.ts:33`](../chain/scripts/test-raft.ts#L33) はブロックと受付ハッシュが一致することを確かめる。

## 14. Ethereum への公開と再構築

- **きっかけ**　運営者が確定データを公開するか、第三者が公開済みのデータを検証する。どちらも通常のブロック生成とは別に実行する。
- **エントリポイント**　[`chain/execution/publication.ts:236`](../chain/execution/publication.ts#L236) の CLI。`publish` と `verify` の設定は[公開手順](architecture.md#ethereum-への公開と再構築)を参照。

```text
publish → publishOnce                             chain/execution/publication.ts
├─ scanL1 → decodeBatches
├─ getBatch → ledgera_getBatch → publication       chain/execution/sequencer.ts
└─ encodeBatch → 送信 → L1 の実行レシートを照合

verify → scanL1 → decodeBatches
└─ reconstruct → openSequencer → sync → admit / seal
   └─ 公開ヘッダーと再実行したヘッダーを照合
```

1. [`chain/execution/publication.ts:167`](../chain/execution/publication.ts#L167) の `publishOnce` は L1 のチェーン ID と投稿者を確認する。[`chain/execution/publication.ts:132`](../chain/execution/publication.ts#L132) の `scanL1` が専用アドレスから自身への成功した取引を集め、[`chain/execution/publication.ts:50`](../chain/execution/publication.ts#L50) の `decodeBatches` が高さ・分割順と圧縮データのハッシュを検証する。
2. [`chain/execution/publication.ts:185`](../chain/execution/publication.ts#L185) の `getBatch` が RPC を通じて [`chain/execution/sequencer.ts:472`](../chain/execution/sequencer.ts#L472) の `publication` を呼ぶ。公開済み末尾があれば確定ハッシュを照合し、続く高さのヘッダー・受付記録・確定記録を取得する。
3. [`chain/execution/publication.ts:31`](../chain/execution/publication.ts#L31) の `encodeBatch` が圧縮・分割する。投稿途中なら既存部分との一致を確かめて残りだけ送る。L1 の再編成で投稿が消えた場合も次回の走査で続きが決まる。
4. `verify` では分割途中のデータがないことを確認し、[`chain/execution/publication.ts:92`](../chain/execution/publication.ts#L92) の `reconstruct` が etcd の代わりに受付と確定の列を `openSequencer` に渡す。フロー 12 の再生処理を通し、全ヘッダーを比較して末尾の高さ、ハッシュ、状態ルートを返す。

**テスト**　[`chain/scripts/test-raft.ts:33`](../chain/scripts/test-raft.ts#L33) の一時環境で Anvil への投稿、巻き戻し、再投稿、受付時刻の改ざん拒否を検査する。

## 取引がどの段階にあるかを調べる

| 確かめたいこと | 対応する関数 | 読み方 |
| --- | --- | --- |
| VASP が依頼を保存したか | [`services/vasp/src/transfers.ts:320`](../services/vasp/src/transfers.ts#L320) の `create` | 送金 ID で `GET /v1/me/transfers/:id` を確認する。`created` や `tr_pending` はチェーンの受付前。 |
| Sequencer が受け付けたか | [`chain/execution/rpc.ts:59`](../chain/execution/rpc.ts#L59) の `proof` | `GET /v1/receipts/{hash}` の通番と署名を見る。`queued` は未処理。通信断だけでは拒否と判断しない。 |
| 受付後に除外されたか | [`chain/execution/sequencer.ts:310`](../chain/execution/sequencer.ts#L310) の `seal` | 受付証の `forwardStatus` が `rejected` なら `forwardError` を見る。実行レシートはない。 |
| 取引が確定して成功したか | [`chain/execution/rpc.ts:106`](../chain/execution/rpc.ts#L106) の `receipt` | `eth_getTransactionReceipt` の `status` は成功が `0x1`、失敗が `0x0`。`null` なら受付・除外の記録も調べる。 |
| VASP が着金を確認したか | [`services/vasp/src/transfers.ts:245`](../services/vasp/src/transfers.ts#L245) の `track` | 受取側の入金履歴で取引ハッシュと金額を確認する。 |
| 検索・監査が追いついたか | [`services/indexer/src/db/store.ts:132`](../services/indexer/src/db/store.ts#L132) の `append` と [`services/auditor/src/db/store.ts:111`](../services/auditor/src/db/store.ts#L111) の `persist` | Indexer の `GET /v1/status` と監査の `GET /v1/fifo/summary` の高さをレシートのブロック番号と比較する。 |
