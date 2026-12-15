# コードをたどる

## はじめに

この文書は、ledgerA の処理を「フロー」ごとに分けて説明する。フローごとに最初に動く関数（エントリポイント）を示し、そこから呼ばれる関数を順にたどる。業務の背景は [概要](overview.md)、構成要素の役割は [アーキテクチャ](architecture.md) に書いてあるので、先に読んでおくと追いやすい。

各フローは次の順で書く。

| 項目 | 内容 |
| --- | --- |
| きっかけ | 誰が何をすると、この処理が始まるか |
| エントリポイント | 最初に動く関数と、その定義場所 |
| 呼び出しの全体像 | 関数の呼び出し順を木の形で示したもの |
| 順にたどる | 各関数が何を確かめ、次に何を呼ぶか |

`services/vasp/src/http.ts:212` のような表記は、そのファイルの 212 行目へのリンクである。リンク先は関数の定義行にしている。入力値の検証や型変換のような小さな共通関数は取り上げない。

### 用語

| 用語 | 意味 |
| --- | --- |
| VASP | 顧客の口座と鍵を預かる事業者。デモでは VASP A と VASP B の 2 社がある |
| L2 | 台帳として使うブロックチェーン。コントラクトはここで動く |
| Gateway | L2 に送る取引をすべて受け付け、受付順に通番を振るサービス |
| Sequencer | L2 のブロックを作るノード。取引の検証と実行は op-reth が担う |
| 署名済み取引 | 送信者が自分の鍵で署名した L2 取引。VASP 管理者、発行体、コンソーシアムの構成員が使う |
| 代理送信 | 顧客は「依頼」に署名するだけで、L2 取引の送信とガス代の支払いを Gateway の代理送信アカウントが受け持つ方式 |
| 受付証 | Gateway が取引を受け付けた証拠。通番、取引ハッシュ、直前の受付証のハッシュに Gateway が署名する |
| ワーカー | HTTP リクエストとは別に動くループ。数秒おきに DB を見て、途中の処理を先へ進める |

## リポジトリの地図

| 場所 | 担当する処理 |
| --- | --- |
| [apps/web](../apps/web) | 顧客・事業者・監査者の画面と、各サービスへの HTTP 中継 |
| [services](../services) | VASP、Gateway、コンソーシアム、Indexer、監査、デモ操作、読み取り用 RPC |
| [contracts/src](../contracts/src) | 登録簿、トークン、代理送信、交換、トラベルルール、受付ログのコントラクト |
| [packages](../packages) | ABI、デプロイ設定、署名データの共通処理 |
| [chain](../chain) | チェーンの初期化、OP Stack・検証ノード・HA 構成の起動 |
| [e2e](../e2e) | デモの各場面を API 経由で確認するテスト |

## 読む前に知っておくこと

### サービスごとの入口

各サービスは `index.ts` から起動する。`index.ts` は部品を組み立て、HTTP の受け口とワーカーを開始する。あるサービスの処理を探すときは、次の表のファイルから読み始める。

| サービス | 起動ファイル | HTTP の受け口を定義する関数 | ワーカー |
| --- | --- | --- | --- |
| VASP | [`services/vasp/src/index.ts`](../services/vasp/src/index.ts) | [`services/vasp/src/http.ts:79`](../services/vasp/src/http.ts#L79) の `vaspApp`、[`services/vasp/src/disclosures.ts:153`](../services/vasp/src/disclosures.ts#L153) の `disclosureRoutes` | 登録・送金・AML の 3 本。[`services/vasp/src/index.ts:125`](../services/vasp/src/index.ts#L125) で開始 |
| Gateway | [`services/gateway/src/index.ts`](../services/gateway/src/index.ts) | [`services/gateway/src/routes/gateway.ts:89`](../services/gateway/src/routes/gateway.ts#L89) の `gatewayApp`、[`services/gateway/src/routes/relay.ts:54`](../services/gateway/src/routes/relay.ts#L54) の `relayRoutes` | 転送ループ。[`services/gateway/src/index.ts:137`](../services/gateway/src/index.ts#L137) で開始 |
| コンソーシアム | [`services/consortium/src/index.ts`](../services/consortium/src/index.ts) | [`services/consortium/src/http.ts:37`](../services/consortium/src/http.ts#L37) の `consortiumApp` | Safe 操作の再開。[`services/consortium/src/index.ts:34`](../services/consortium/src/index.ts#L34) で開始 |
| demo-tools | [`services/demo-tools/src/index.ts`](../services/demo-tools/src/index.ts) | 同じファイルに直接定義 | なし |
| 監査 | [`services/auditor/src/index.ts`](../services/auditor/src/index.ts) | [`services/auditor/src/http.ts:25`](../services/auditor/src/http.ts#L25) の `auditorApp`、[`services/auditor/src/trace.ts:107`](../services/auditor/src/trace.ts#L107) の `traceRoutes` | 定期監査。[`services/auditor/src/index.ts:32`](../services/auditor/src/index.ts#L32) で開始 |
| Indexer | [`services/indexer/src/index.ts`](../services/indexer/src/index.ts) | [`services/indexer/src/http.ts:81`](../services/indexer/src/http.ts#L81) の `indexerRoutes` | 同期と失敗理由の分類。[`services/indexer/src/index.ts:91`](../services/indexer/src/index.ts#L91) で開始 |

### 画面からサービスまで

画面のボタンを押すと、ブラウザは [`apps/web/src/api.ts:12`](../apps/web/src/api.ts#L12) の `api` で `/api/<サービス名>/<パス>` を呼ぶ。Next.js 側では [`apps/web/app/api/[service]/[...segments]/route.ts:7`](../apps/web/app/api/%5Bservice%5D/%5B...segments%5D/route.ts#L7) の `handle` が受け取り、[`apps/web/src/api-proxy.ts:195`](../apps/web/src/api-proxy.ts#L195) の `proxyApi` を呼ぶ。`proxyApi` はサービス名・パス・HTTP メソッドを許可表と照合し、管理者向け API には管理者トークンを付けて、対象のサービスへ転送する。

この中継はすべての画面操作で同じなので、以降のフローでは、サービスが HTTP リクエストを受け取ったところをエントリポイントとする。

### L2 への書き込みは Gateway を通る

L2 の状態を変える処理は、すべて Gateway に取引を渡す。Gateway の入口は 2 つある。

| Gateway の入口 | 渡すもの | 使う場面 | 呼び出し側の関数 |
| --- | --- | --- | --- |
| `POST /rpc` | 署名済み取引 | KYC 登録、発行、振替、コンソーシアムの承認と実行 | [`packages/shared/src/raw-gateway.ts:88`](../packages/shared/src/raw-gateway.ts#L88) の `submit` |
| `POST /relay/v1/forward` | 顧客が署名した依頼 | 顧客の送金と交換 | [`services/vasp/src/transfer-gateway.ts:148`](../services/vasp/src/transfer-gateway.ts#L148) の `forward` |

Gateway が受け取った後の処理は、どのフローでも [フロー 7](#7-gateway-の受付から-l2-への取り込みまで) と同じである。フロー 2〜6 と 9 では「Gateway に渡す」ところまでを説明し、続きはフロー 7 にまとめる。

HTTP の応答を返した時点で処理が終わっていないフローもある。送金や交換では、HTTP のハンドラは依頼を DB に保存するだけで、L2 への送信と結果の確認はワーカーが進める。

## フローの一覧

| フロー | きっかけ | エントリポイント |
| --- | --- | --- |
| [1. 口座開設](#1-口座開設) | 顧客が口座開設を申し込む | VASP の `POST /v1/customers` |
| [2. KYC の承認と L2 への登録](#2-kyc-の承認と-l2-への登録) | VASP 管理者が KYC を承認する | VASP の `POST /v1/admin/customers/:id/kyc/approve` |
| [3. tJPY の発行](#3-tjpy-の発行) | 発行体が VASP の自己勘定に発行する | demo-tools の `POST /v1/treasury/:vasp/issue` |
| [4. 自己勘定から顧客への振替](#4-自己勘定から顧客への振替) | VASP 管理者が顧客に入金する | demo-tools の `POST /v1/treasury/:vasp/deposit` |
| [5. 送金](#5-送金) | 顧客が送金を依頼する | VASP の `POST /v1/me/transfers` と送金ワーカー |
| [6. tJPY と tUSD の交換](#6-tjpy-と-tusd-の交換) | 顧客が見積もりを取り、交換を依頼する | VASP の `POST /v1/me/swaps/quote`、`POST /v1/me/swaps` と送金ワーカー |
| [7. Gateway の受付から L2 への取り込みまで](#7-gateway-の受付から-l2-への取り込みまで) | フロー 2〜6、9 が Gateway に取引を渡す | Gateway の `POST /rpc`、`POST /relay/v1/forward` と転送ループ |
| [8. op-reth の取引検証とブロック構築](#8-op-reth-の取引検証とブロック構築) | Gateway が Sequencer に取引を送る | op-reth の `send_pool_transaction` と `try_build` |
| [9. AML アラートと口座遮断](#9-aml-アラートと口座遮断) | 入金を検知し、VASP 管理者が遮断を申請する | VASP の AML ワーカー、`POST /v1/admin/alerts/:id/request-freeze`、コンソーシアムの `POST /v1/proposals/:id/approve` |
| [10. 受付順の監査](#10-受付順の監査) | 一定間隔、または監査者の再検査 | 監査の定期ワーカーと `POST /v1/fifo/run` |
| [11. アドレスの追跡と氏名の開示請求](#11-アドレスの追跡と氏名の開示請求) | 監査者がアドレスを調べ、氏名の開示を求める | 監査の `GET /v1/trace/:address`、`POST /v1/disclosures` |
| [12. Sequencer の切替](#12-sequencer-の切替) | HA 構成でリーダーが替わる | Gateway の転送ループが呼ぶ同期処理 |
| [13. Indexer の取り込み](#13-indexer-の取り込み) | L2 に新しいブロックができる | Indexer の同期ワーカーと失敗分類ワーカー |

## 1. 口座開設

- **きっかけ**　顧客がウォレット画面で口座開設フォームを送信する。画面は VASP の `POST /v1/customers` を呼ぶ。 [`apps/web/src/wallet.tsx:84`](../apps/web/src/wallet.tsx#L84)
- **エントリポイント**　[`services/vasp/src/http.ts:110`](../services/vasp/src/http.ts#L110) にある `POST /v1/customers` のハンドラ。

```text
POST /v1/customers              services/vasp/src/http.ts
└─ VaspStore.createCustomer     services/vasp/src/db/store.ts
```

1. ハンドラは氏名・生年月日・住所・メールアドレスの形式を検証し、[`services/vasp/src/db/store.ts:119`](../services/vasp/src/db/store.ts#L119) の `createCustomer` を呼ぶ。
2. `createCustomer` は顧客番号を採番し、VASP の DB に顧客を保存する。KYC の状態は `pending`（審査待ち）で始まる。同じメールアドレスが登録済みなら `CUSTOMER_EXISTS` を返す。

この時点では顧客のウォレットはなく、L2 にも何も書かれていない。どちらもフロー 2 で作る。

## 2. KYC の承認と L2 への登録

- **きっかけ**　VASP 管理者が管理画面で顧客の KYC を承認する。画面は VASP の `POST /v1/admin/customers/:id/kyc/approve` を呼ぶ。 [`apps/web/src/management.tsx:201`](../apps/web/src/management.tsx#L201)
- **エントリポイント**　[`services/vasp/src/http.ts:212`](../services/vasp/src/http.ts#L212) にあるハンドラ。同じハンドラが登録（`register`）、停止（`suspend`）、再開（`reinstate`）を扱い、KYC の承認は `register` にあたる。

```text
POST /v1/admin/customers/:id/kyc/approve     services/vasp/src/http.ts
└─ customerService.mutate                     services/vasp/src/customers.ts
   ├─ VaspStore.prepareRegistry               services/vasp/src/db/store.ts
   │  ├─ create（顧客の鍵を生成）             services/vasp/src/wallet-vault.ts
   │  └─ registryChain.build                  services/vasp/src/chain.ts
   └─ processRequest                          services/vasp/src/customers.ts
      ├─ rawGateway.submit ──HTTP──▶ Gateway POST /rpc（フロー 7）
      │     └─ L2: KycRegistry.registerAccount   contracts/src/KycRegistry.sol
      ├─ registryChain.wait                   services/vasp/src/chain.ts
      └─ VaspStore.settleRegistry             services/vasp/src/db/store.ts
```

1. ハンドラは顧客 ID と操作名 `register` を、[`services/vasp/src/customers.ts:89`](../services/vasp/src/customers.ts#L89) の `mutate` に渡す。`mutate` は登録簿への操作を 1 件ずつ順番に実行する。
2. `mutate` は [`services/vasp/src/db/store.ts:245`](../services/vasp/src/db/store.ts#L245) の `prepareRegistry` を呼ぶ。この関数は L2 に送る取引を用意して DB に残す。同じ顧客に同じ操作の登録要求が残っていれば、新しく作らずにそれを返す。却下済みの顧客や、別の登録要求が処理中の場合はエラーにする。
3. 顧客にウォレットがなければ、`prepareRegistry` は [`services/vasp/src/wallet-vault.ts:17`](../services/vasp/src/wallet-vault.ts#L17) の `create` で顧客の鍵を生成し、アドレスと暗号化した秘密鍵を保存する。
4. 続いて `prepareRegistry` は、`mutate` から渡された署名用の関数を通じて [`services/vasp/src/chain.ts:108`](../services/vasp/src/chain.ts#L108) の `build` を呼ぶ。`build` は `KycRegistry.registerAccount(顧客アドレス, 種別, 有効期限)` を呼び出す L2 取引を組み立て、VASP の管理者鍵で署名する。`prepareRegistry` は署名済み取引とそのハッシュを登録要求として保存する。
5. `mutate` は登録要求を [`services/vasp/src/customers.ts:35`](../services/vasp/src/customers.ts#L35) の `processRequest` に渡す。`processRequest` は取引がまだ L2 に入っていないことを確かめ、[`packages/shared/src/raw-gateway.ts:88`](../packages/shared/src/raw-gateway.ts#L88) の `submit` で Gateway の `POST /rpc` に送る。Gateway 側の処理はフロー 7 に続く。
6. 取引が L2 で実行されると、[`contracts/src/KycRegistry.sol:138`](../contracts/src/KycRegistry.sol#L138) の `registerAccount` が動く。送信者が有効な VASP の管理者であることを確かめ、顧客アドレスの所属 VASP・種別・状態（`ACTIVE`）・有効期限を登録簿に書き込む。
7. `processRequest` は [`services/vasp/src/chain.ts:225`](../services/vasp/src/chain.ts#L225) の `wait` で L2 の実行結果を待ち、[`services/vasp/src/db/store.ts:324`](../services/vasp/src/db/store.ts#L324) の `settleRegistry` に渡す。成功していれば顧客を `approved` に更新し、登録取引のハッシュとブロック位置を保存する。
8. 結果を待ちきれなかった場合、ハンドラは `REGISTRY_PENDING` を返すが、登録要求は DB に残る。ワーカーである [`services/vasp/src/customers.ts:110`](../services/vasp/src/customers.ts#L110) の `poll` が 2 秒おきに [`services/vasp/src/customers.ts:103`](../services/vasp/src/customers.ts#L103) の `recover` を呼び、残っている登録要求から `processRequest` をやり直す。

**テスト**　応答待ちの状態から再開しても、同じアドレスと取引ハッシュで承認されることを確かめる。 [`services/vasp/test/kyc.integration.test.ts:91`](../services/vasp/test/kyc.integration.test.ts#L91)

## 3. tJPY の発行

- **きっかけ**　VASP 管理画面の「tJPY の発行と自己勘定」で発行額を入力する。画面は demo-tools の `POST /v1/treasury/:vasp/issue` を呼ぶ。 [`apps/web/src/demo-treasury.tsx:31`](../apps/web/src/demo-treasury.tsx#L31)
- **エントリポイント**　[`services/demo-tools/src/index.ts:211`](../services/demo-tools/src/index.ts#L211) にあるハンドラ。

```text
POST /v1/treasury/:vasp/issue          services/demo-tools/src/index.ts
└─ treasuryService.issue               services/demo-tools/src/treasury.ts
   └─ mintService.submit               services/demo-tools/src/mint.ts
      ├─ 取引の準備: requireTreasury → mintChain.mint → mintChain.build
      └─ settle
         └─ rawGateway.submit ──HTTP──▶ Gateway POST /rpc（フロー 7）
               └─ L2: LedgerToken.mint    contracts/src/LedgerToken.sol
```

1. ハンドラは VASP と金額、操作を識別するキー（`Idempotency-Key`）を確かめ、[`services/demo-tools/src/treasury.ts:236`](../services/demo-tools/src/treasury.ts#L236) の `issue` を呼ぶ。実際の処理は [`services/demo-tools/src/treasury.ts:82`](../services/demo-tools/src/treasury.ts#L82) にある。`issue` は、同じキーの操作が記録済みなら、新しく発行せずにその結果を返す。
2. `issue` は [`services/demo-tools/src/mint.ts:263`](../services/demo-tools/src/mint.ts#L263) の `submit` に、取引を準備する関数を渡す。この関数は、まず [`services/demo-tools/src/treasury.ts:67`](../services/demo-tools/src/treasury.ts#L67) の `requireTreasury` で、発行先の自己勘定が登録簿に登録され有効であることを確かめる。次に [`services/demo-tools/src/mint.ts:77`](../services/demo-tools/src/mint.ts#L77) の `mint` を呼ぶ。`mint` は `LedgerToken.mint(自己勘定, 金額)` の呼び出しを作り、[`services/demo-tools/src/mint.ts:87`](../services/demo-tools/src/mint.ts#L87) の `build` が発行体の鍵で L2 取引に署名する。
3. `submit` は署名済み取引とハッシュをデモ用 DB に保存し、[`services/demo-tools/src/mint.ts:194`](../services/demo-tools/src/mint.ts#L194) の `settle` を呼ぶ。`settle` は [`packages/shared/src/raw-gateway.ts:88`](../packages/shared/src/raw-gateway.ts#L88) の `submit` で Gateway の `POST /rpc` に送り（フロー 7）、L2 の実行結果に応じて記録を `confirmed` か `failed` に更新する。
4. L2 では [`contracts/src/LedgerToken.sol:75`](../contracts/src/LedgerToken.sol#L75) の `mint` が動く。呼び出せるのは発行権限を持つアドレスだけである。残高を増やす前に、[`contracts/src/LedgerToken.sol:157`](../contracts/src/LedgerToken.sol#L157) の `_update` が発行先の保有資格を確かめる。

VASP A の自己勘定が登録簿に未登録のときは、`issue` が発行の前に `registerAccount` の取引を同じ経路で送る。

発行体画面は demo-tools の `GET /v1/issuer/overview` で結果を表示する。ハンドラ（[`services/demo-tools/src/index.ts:190`](../services/demo-tools/src/index.ts#L190)）は [`services/demo-tools/src/treasury.ts:170`](../services/demo-tools/src/treasury.ts#L170) の `issuerOverview` を呼び、同じブロック時点の総供給量と各 VASP の自己勘定残高を L2 から読んで、DB の発行履歴と合わせて返す。

## 4. 自己勘定から顧客への振替

- **きっかけ**　VASP 管理者が管理画面で顧客への入金額を入力する。画面は demo-tools の `POST /v1/treasury/:vasp/deposit` を呼ぶ。 [`apps/web/src/management.tsx:159`](../apps/web/src/management.tsx#L159)
- **エントリポイント**　[`services/demo-tools/src/index.ts:229`](../services/demo-tools/src/index.ts#L229) にあるハンドラ。

```text
POST /v1/treasury/:vasp/deposit        services/demo-tools/src/index.ts
└─ treasuryService.deposit             services/demo-tools/src/treasury.ts
   └─ distribute                       services/demo-tools/src/treasury.ts
      └─ mintService.submit            services/demo-tools/src/mint.ts
         ├─ 取引の準備: requireTreasury → 自己勘定の鍵で依頼に署名 → mintChain.build
         └─ settle
            └─ rawGateway.submit ──HTTP──▶ Gateway POST /rpc（フロー 7）
                  └─ L2: LedgerForwarder.execute → LedgerToken.transfer
```

1. ハンドラは [`services/demo-tools/src/treasury.ts:238`](../services/demo-tools/src/treasury.ts#L238) の `deposit` を呼び、`deposit` は [`services/demo-tools/src/treasury.ts:109`](../services/demo-tools/src/treasury.ts#L109) の `distribute` を呼ぶ。
2. `distribute` は、フロー 3 と同じ [`services/demo-tools/src/mint.ts:263`](../services/demo-tools/src/mint.ts#L263) の `submit` に、取引を準備する関数を渡す。この関数は、自己勘定が有効であること、入金先が自社の有効な顧客であること、自己勘定の tJPY 残高が足りることを確かめる。
3. 確認が済むと、同じ関数が「自己勘定から顧客へ tJPY を `transfer` する」という依頼を作り、自己勘定の鍵で署名する。この依頼を `LedgerForwarder.execute` に渡す L2 取引を、[`services/demo-tools/src/mint.ts:87`](../services/demo-tools/src/mint.ts#L87) の `build` が組み立てて署名する。
4. 保存、Gateway への送信、結果の記録はフロー 3 の手順 3 と同じである。
5. L2 では [`contracts/src/LedgerForwarder.sol:20`](../contracts/src/LedgerForwarder.sol#L20) の `execute` が [`contracts/src/LedgerForwarder.sol:32`](../contracts/src/LedgerForwarder.sol#L32) の `_execute` を呼ぶ。`_execute` は依頼の署名者（自己勘定）が登録簿で有効であることを確かめ、署名者の名義でトークンの `transfer` を呼ぶ。トークン側では [`contracts/src/LedgerToken.sol:157`](../contracts/src/LedgerToken.sol#L157) の `_update` が、送り手と受け手の保有資格を確かめてから残高を移す。

**テスト**　場面 1 の E2E は、発行と振替の前後で残高を照合する。 [`e2e/scenes/scene1-5.test.ts:316`](../e2e/scenes/scene1-5.test.ts#L316)

## 5. 送金

- **きっかけ**　顧客がウォレット画面で宛先・通貨・金額を入力して送金する。画面は VASP の `POST /v1/me/transfers` を呼ぶ。 [`apps/web/src/wallet.tsx:220`](../apps/web/src/wallet.tsx#L220)
- **エントリポイント**　2 つある。
  - 受付: [`services/vasp/src/http.ts:151`](../services/vasp/src/http.ts#L151) にある `POST /v1/me/transfers` のハンドラ。
  - 受付後の処理: [`services/vasp/src/transfers.ts:323`](../services/vasp/src/transfers.ts#L323) にある送金ワーカーの `poll`。VASP の起動時に [`services/vasp/src/index.ts:127`](../services/vasp/src/index.ts#L127) で開始する。

HTTP のハンドラは送金を DB に保存して応答を返す。宛先の確認、トラベルルール、L2 への送信、結果の確認は、すべてワーカーが送金の「状態」を見ながら進める。

| 状態 | 意味 | 次に進める関数 |
| --- | --- | --- |
| `created` | 受け付けた直後 | `route` が宛先を確かめ、トラベルルールの要否を決める |
| `tr_pending` | 受取側 VASP の承認待ち | `travelRuleService.advance` |
| `tr_approved` | 受取側 VASP が承認した | `route` が L2 への送信に進む |
| `submitted` | Gateway が受け付けた | `resolveInclusion` |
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
│  └─ transferGateway.forward ──HTTP──▶ Gateway POST /relay/v1/forward（フロー 7）
│        └─ L2: LedgerForwarder.execute → LedgerToken.transfer / transferWithTravelRule
└─ submitted
   └─ resolveInclusion → confirm                services/vasp/src/transfers.ts
```

![送金側と受取側の VASP の間を流れる電文と、L2 に渡す署名付き承認](figures/travel-rule-data-flow.drawio.svg)

### 受付

1. ハンドラはログイン中の顧客を特定し、入力を検証して [`services/vasp/src/transfers.ts:342`](../services/vasp/src/transfers.ts#L342) の `create` を呼ぶ。
2. `create` は [`services/vasp/src/db/transfers.ts:135`](../services/vasp/src/db/transfers.ts#L135) の `TransferStore.create` を呼ぶ。顧客が KYC 承認済みであることと、同じウォレットで進行中の操作がないことを確かめ、送金を状態 `created` で保存する。ハンドラは HTTP 201 を返す。

### ワーカーが宛先を確かめる

3. `poll` は 2 秒おきに [`services/vasp/src/transfers.ts:293`](../services/vasp/src/transfers.ts#L293) の `sweep` を呼ぶ。`sweep` は未完了の送金を DB から取り出し、1 件ずつ [`services/vasp/src/transfers.ts:165`](../services/vasp/src/transfers.ts#L165) の `route` に渡す。`route` は送金の状態に応じて次の処理を選ぶ。
4. 状態が `created` のとき、`route` は [`services/vasp/src/transfer-chain.ts:111`](../services/vasp/src/transfer-chain.ts#L111) の `recipient` で、宛先が登録簿で保有資格を持つことと所属 VASP を調べる。資格がなければ送金を `failed` にする。
5. 続いて [`services/vasp/src/transfer-chain.ts:126`](../services/vasp/src/transfer-chain.ts#L126) の `needsTravelRule` を呼ぶ。この関数は L2 の [`contracts/src/TravelRuleCompliance.sol:24`](../contracts/src/TravelRuleCompliance.sol#L24) にある `requiresTravelRule` を読む。送り手と受け手がどちらも顧客で、所属 VASP が異なるときに承認が必要になる。不要な場合は手順 11 に進む。

### トラベルルールの承認を得る（VASP をまたぐ送金のみ）

6. `route` は [`services/vasp/src/travel-rules.ts:251`](../services/vasp/src/travel-rules.ts#L251) の `begin` を呼ぶ。`begin` は送金人の氏名・生年月日・住所と受取人の氏名・アドレスを入れた電文を作り、ランダムな参照 ID を付ける。[`services/vasp/src/db/travel-rules.ts:169`](../services/vasp/src/db/travel-rules.ts#L169) の `TravelRuleStore.begin` が電文を保存し、送金を `tr_pending` にする。
7. 次の周回で `route` は [`services/vasp/src/travel-rules.ts:284`](../services/vasp/src/travel-rules.ts#L284) の `advance` を呼ぶ。`advance` は初回に、受取側 VASP の `POST /vasp/v1/travel-rule/transfers` へ電文を送る。2 回目以降は同じ参照 ID で承認結果を照会する。どちらのリクエストにも送付側 VASP の鍵で HTTP 署名を付ける。
8. 受取側 VASP では、[`services/vasp/src/http.ts:296`](../services/vasp/src/http.ts#L296) のハンドラが HTTP 署名を検証し、[`services/vasp/src/travel-rules.ts:178`](../services/vasp/src/travel-rules.ts#L178) の `receive` を呼ぶ。`receive` は受取人が自社の承認済み顧客であることを確かめ、電文の氏名と登録氏名を照合して、[`services/vasp/src/db/travel-rules.ts:87`](../services/vasp/src/db/travel-rules.ts#L87) の `inbox` で保存する。
9. 受取側 VASP の管理者が管理画面で承認すると、`POST /v1/admin/travel-rule/:refId/approve` のハンドラ（[`services/vasp/src/http.ts:345`](../services/vasp/src/http.ts#L345)）が [`services/vasp/src/travel-rules.ts:224`](../services/vasp/src/travel-rules.ts#L224) の `decide` を呼ぶ。`decide` は [`services/vasp/src/travel-rules.ts:82`](../services/vasp/src/travel-rules.ts#L82) の `proof` で「署名付き承認」を作る。これは参照 ID・当事者・通貨・金額・期限に、受取側 VASP のトラベルルール用の鍵で署名したものである。
10. 送付側の `advance` は、照会で受け取った署名付き承認を [`services/vasp/src/travel-rules.ts:95`](../services/vasp/src/travel-rules.ts#L95) の `approved` で検証する。署名者が登録簿に載っている受取側 VASP の鍵と一致すれば、[`services/vasp/src/db/travel-rules.ts:199`](../services/vasp/src/db/travel-rules.ts#L199) の `TravelRuleStore.advance` が送金を `tr_approved` にする。

### L2 に送る

11. `route` は [`services/vasp/src/db/transfers.ts:217`](../services/vasp/src/db/transfers.ts#L217) の `signer` で、VASP が預かっている顧客の鍵を取り出す。状態が `tr_approved` のときは、[`services/vasp/src/travel-rules.ts:323`](../services/vasp/src/travel-rules.ts#L323) の `approval` で署名付き承認も取り出す。
12. `route` は [`services/vasp/src/transfer-chain.ts:134`](../services/vasp/src/transfer-chain.ts#L134) の `plan` を呼ぶ。`plan` は、署名付き承認があれば `transferWithTravelRule`、なければ通常の `transfer` を呼ぶ依頼を作る。[`services/vasp/src/transfer-chain.ts:53`](../services/vasp/src/transfer-chain.ts#L53) の `sign` が顧客の鍵でこの依頼に署名する。
13. `route` は依頼を DB に保存してから、[`services/vasp/src/transfer-gateway.ts:148`](../services/vasp/src/transfer-gateway.ts#L148) の `forward` で Gateway の `POST /relay/v1/forward` に送る（フロー 7）。Gateway が返した受付証から取引ハッシュと通番を保存し、送金を `submitted` にする。
14. L2 では [`contracts/src/LedgerForwarder.sol:20`](../contracts/src/LedgerForwarder.sol#L20) の `execute` が、署名者である顧客が登録簿で有効であることを確かめ、顧客の名義でトークンを呼ぶ。VASP をまたぐ送金では [`contracts/src/LedgerToken.sol:60`](../contracts/src/LedgerToken.sol#L60) の `transferWithTravelRule` が、[`contracts/src/TravelRuleCompliance.sol:35`](../contracts/src/TravelRuleCompliance.sol#L35) の `consume` を呼ぶ。`consume` は承認の内容が実際の送金と一致すること、期限内であること、未使用であること、署名者が受取側 VASP の鍵であることを確かめる。その後 [`contracts/src/LedgerToken.sol:157`](../contracts/src/LedgerToken.sol#L157) の `_update` が保有資格と凍結を確かめて残高を移す。承認が必要な送金を通常の `transfer` で送ると、`_update` が `TravelRuleRequired` で取引を失敗させる。

### 結果を確かめる

15. 状態が `submitted` になると、`route` は [`services/vasp/src/transfers.ts:69`](../services/vasp/src/transfers.ts#L69) の `resolveInclusion` を呼ぶ。この関数は [`services/vasp/src/transfer-chain.ts:212`](../services/vasp/src/transfer-chain.ts#L212) の `execution` で L2 の実行結果を読み、依頼が実行されて移転イベントが出ていれば、[`services/vasp/src/transfers.ts:83`](../services/vasp/src/transfers.ts#L83) の `confirm` で送金を `confirmed` にしてブロック位置を記録する。実行に失敗していれば `failed` にして理由を残す。
16. VASP をまたぐ送金では、送付側の [`services/vasp/src/travel-rules.ts:339`](../services/vasp/src/travel-rules.ts#L339) の `report` が、受取側 VASP に取引ハッシュを通知する。

### 受取側で入金を記録する

17. 受取側 VASP でも同じワーカーが動いている。`sweep` は最初に [`services/vasp/src/transfers.ts:250`](../services/vasp/src/transfers.ts#L250) の `track` を呼ぶ。`track` は新しい L2 ブロックごとに [`services/vasp/src/transfer-chain.ts:306`](../services/vasp/src/transfer-chain.ts#L306) の `events` で移転イベントを読み、[`services/vasp/src/db/transfers.ts:282`](../services/vasp/src/db/transfers.ts#L282) の `saveBlock` に渡す。`saveBlock` は宛先が自社顧客のイベントを入金として保存する。この入金はフロー 9 の AML 検知の対象になる。
18. `track` は保存済みのブロックと L2 のブロックのハッシュを比べる。食い違っていれば L2 が再編成されたと判断し、[`services/vasp/src/db/transfers.ts:410`](../services/vasp/src/db/transfers.ts#L410) の `rewind` を呼ぶ。取り消されたブロックの入金は `reorged` に、出金は `submitted` に戻り、新しいブロックから記録し直す。

### 履歴を表示する

管理画面は VASP の `GET /v1/admin/transfers` を呼ぶ。ハンドラ（[`services/vasp/src/http.ts:194`](../services/vasp/src/http.ts#L194)）は [`services/vasp/src/transfers.ts:363`](../services/vasp/src/transfers.ts#L363) の `history` を呼び、`history` は [`services/vasp/src/db/transfers.ts:187`](../services/vasp/src/db/transfers.ts#L187) の `TransferStore.history` で自社の DB から送金と入金の明細を読む。

**テスト**　場面 3 の E2E は、VASP 間の承認と着金を同じ参照 ID で照合する。結合テストは履歴のページ送りと、再編成時の巻き戻しを確かめる。 [`e2e/scenes/scene1-5.test.ts:391`](../e2e/scenes/scene1-5.test.ts#L391) · [`services/vasp/test/transfers.integration.test.ts:97`](../services/vasp/test/transfers.integration.test.ts#L97) · [`services/vasp/test/transfers.integration.test.ts:126`](../services/vasp/test/transfers.integration.test.ts#L126)

## 6. tJPY と tUSD の交換

- **きっかけ**　顧客がウォレット画面で見積もりを取り、その見積もりで交換を実行する。画面は VASP の `POST /v1/me/swaps/quote` と `POST /v1/me/swaps` を順に呼ぶ。 [`apps/web/src/wallet.tsx:364`](../apps/web/src/wallet.tsx#L364) · [`apps/web/src/wallet.tsx:380`](../apps/web/src/wallet.tsx#L380)
- **エントリポイント**　3 つある。
  - 見積もり: [`services/vasp/src/http.ts:220`](../services/vasp/src/http.ts#L220) にある `POST /v1/me/swaps/quote` のハンドラ。
  - 交換の依頼: [`services/vasp/src/http.ts:237`](../services/vasp/src/http.ts#L237) にある `POST /v1/me/swaps` のハンドラ。
  - 依頼後の処理: フロー 5 と同じ送金ワーカーの `poll`。`poll` が [`services/vasp/src/swaps.ts:191`](../services/vasp/src/swaps.ts#L191) の `sweep` を呼ぶ。

交換の相手は VASP B の自己勘定である。VASP B が提示した見積もりに、VASP B の自己勘定の鍵で署名が付く。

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
│  └─ transferGateway.forward ──HTTP──▶ Gateway POST /relay/v1/forward（フロー 7）
│        └─ L2: LedgerForwarder.executeAll → LedgerToken.approve、AtomicSwap.fill
└─ 送信済み
   └─ settle → swapChain.receipt → confirm      services/vasp/src/swaps.ts
```

![AtomicSwap が tJPY と tUSD を同じ取引で移転する](figures/atomic-swap.drawio.svg)

### 見積もりを取る

1. 見積もりのハンドラは、顧客が承認済みのウォレットを持つことを確かめ、[`services/vasp/src/quotes.ts:134`](../services/vasp/src/quotes.ts#L134) の `acquire` を呼ぶ。`acquire` は、交換の相手方である VASP B が登録簿で有効であることを確かめ、VASP B の `POST /vasp/v1/rfq/quotes` に HTTP 署名付きで問い合わせる。
2. VASP B では、[`services/vasp/src/http.ts:278`](../services/vasp/src/http.ts#L278) のハンドラが [`services/vasp/src/quotes.ts:80`](../services/vasp/src/quotes.ts#L80) の `issue` を呼ぶ。`issue` は、依頼者のアドレスが問い合わせ元の VASP に所属し、保有資格を持つことを確かめる。続いてレートから金額を計算する。見積もり（双方のアドレス、2 つの通貨と金額、期限）に自己勘定の鍵で署名して返す。
3. VASP A の `acquire` は、返ってきた見積もりが依頼と一致することと、署名者が VASP B の自己勘定であることを検証する。[`services/vasp/src/db/swaps.ts:64`](../services/vasp/src/db/swaps.ts#L64) の `SwapStore.quote` で保存し、見積もり ID を顧客に返す。

### 交換を依頼する

4. 交換のハンドラは見積もり ID を [`services/vasp/src/swaps.ts:182`](../services/vasp/src/swaps.ts#L182) の `submit` に渡す。`submit` は [`services/vasp/src/db/swaps.ts:108`](../services/vasp/src/db/swaps.ts#L108) の `SwapStore.submit` を呼ぶ。見積もりが期限内で、同じウォレットに進行中の操作がなければ、状態を `submitted` にする。ハンドラは HTTP 201 を返す。

### ワーカーが L2 に送る

5. 送金ワーカーの `poll` は `sweep` を呼び、`sweep` は未完了の交換を 1 件ずつ [`services/vasp/src/swaps.ts:118`](../services/vasp/src/swaps.ts#L118) の `process` に渡す。
6. まだ Gateway に送っていない交換では、`process` が [`services/vasp/src/swap-chain.ts:33`](../services/vasp/src/swap-chain.ts#L33) の `plan` を呼ぶ。`plan` は 2 件の依頼を作り、顧客の鍵で署名する。1 件目は、顧客が渡す通貨を `AtomicSwap` が引き出せるようにする `approve`。2 件目は、見積もりと VASP B の署名を渡す `AtomicSwap.fill` である。
7. `process` は 2 件の依頼を DB に保存し、フロー 5 と同じ [`services/vasp/src/transfer-gateway.ts:148`](../services/vasp/src/transfer-gateway.ts#L148) の `forward` で Gateway に送る（フロー 7）。Gateway は 2 件を `LedgerForwarder.executeAll` の呼び出し 1 回にまとめる。
8. L2 では [`contracts/src/LedgerForwarder.sol:25`](../contracts/src/LedgerForwarder.sol#L25) の `executeAll` が、`approve`、`fill` の順に実行する。[`contracts/src/AtomicSwap.sol:29`](../contracts/src/AtomicSwap.sol#L29) の `fill` は、呼び出し元が見積もりの依頼者であること、期限内であること、見積もりが未使用であること、VASP B の署名が正しいことを確かめる。その後、顧客から VASP B へ、VASP B から顧客へと 2 つの通貨を移す。どこかで失敗すると取引全体が取り消されるので、片方の通貨だけが移ることはない。

### 結果を確かめる

9. 送信済みの交換では、`process` は [`services/vasp/src/swaps.ts:42`](../services/vasp/src/swaps.ts#L42) の `settle` を呼ぶ。`settle` は [`services/vasp/src/swap-chain.ts:78`](../services/vasp/src/swap-chain.ts#L78) の `receipt` で L2 の実行結果を読み、見積もりに対応する `Filled` イベントがあれば、[`services/vasp/src/swaps.ts:57`](../services/vasp/src/swaps.ts#L57) の `confirm` で状態を `confirmed` にする。

**テスト**　コントラクトのテストは 2 つの呼び出しがまとめて成功することを確かめる。場面 2 の E2E は、期限切れの見積もりで両者の残高が変わらないことも確かめる。 [`contracts/test/AtomicSwap.t.sol:156`](../contracts/test/AtomicSwap.t.sol#L156) · [`e2e/scenes/scene1-5.test.ts:331`](../e2e/scenes/scene1-5.test.ts#L331)

## 7. Gateway の受付から L2 への取り込みまで

- **きっかけ**　フロー 2〜6 と 9 が、L2 に書き込む取引を Gateway に渡す。
- **エントリポイント**　3 つある。
  - 署名済み取引の入口: [`services/gateway/src/routes/gateway.ts:100`](../services/gateway/src/routes/gateway.ts#L100) にある `POST /rpc` のハンドラ。
  - 代理送信の入口: [`services/gateway/src/routes/relay.ts:64`](../services/gateway/src/routes/relay.ts#L64) にある `POST /relay/v1/forward` のハンドラ。
  - 受付後の処理: [`services/gateway/src/chain/forwarder.ts:84`](../services/gateway/src/chain/forwarder.ts#L84) にある転送ループ `runForwarder`。Gateway の起動時に [`services/gateway/src/index.ts:137`](../services/gateway/src/index.ts#L137) で開始する。

2 つの入口は、どちらも同じ `submit` に合流する。`submit` が受付証を発行して受付ログに保存し、転送ループがその順に Sequencer へ送る。

```text
[HTTP] POST /rpc                       services/gateway/src/routes/gateway.ts
└─ accept                               services/gateway/src/domain/admission.ts
   ├─ decodeTransaction
   └─ submit ◀──────────────────────────┐
                                        │
[HTTP] POST /relay/v1/forward           │  services/gateway/src/routes/relay.ts
├─ prepareForwardCall                   │  services/gateway/src/domain/relay.ts
├─ simulate                             │  services/gateway/src/chain/relay.ts
└─ acceptRelay ─────────────────────────┘  services/gateway/src/domain/admission.ts

submit                                  services/gateway/src/domain/admission.ts
├─ senderState                          services/gateway/src/chain/sequencer.ts
└─ append（受付証と取引を受付ログへ）   services/gateway/src/db/store.ts

[ループ] runForwarder                   services/gateway/src/chain/forwarder.ts
├─ 同期処理                             services/gateway/src/index.ts
│  ├─ 取り込み位置の記録 → recordBlock  services/gateway/src/chain/inclusion.ts
│  └─ 受付ログのコミット → acceptCommit services/gateway/src/chain/commit.ts
├─ queued                               services/gateway/src/db/store.ts
├─ sendRawTransaction ──RPC──▶ Sequencer（フロー 8）
└─ setForwardResult                     services/gateway/src/db/store.ts
```

![署名済み取引と代理送信が Gateway の受付に集まり、L2 で実行される経路](figures/transaction-flow.drawio.svg)

### 入口 A: 署名済み取引

1. `POST /rpc` のハンドラは JSON-RPC の `eth_sendRawTransaction` と、応答に受付証を含める `ledgera_sendRawTransaction` を受け取る。どちらも取引データを [`services/gateway/src/domain/admission.ts:379`](../services/gateway/src/domain/admission.ts#L379) の `accept` に渡す。
2. `accept` は [`services/gateway/src/domain/admission.ts:120`](../services/gateway/src/domain/admission.ts#L120) の `decodeTransaction` で取引の形式と手数料の設定を検査し、署名から送信者を復元する。その結果を [`services/gateway/src/domain/admission.ts:231`](../services/gateway/src/domain/admission.ts#L231) の `submit` に渡す。

### 入口 B: 代理送信

3. `POST /relay/v1/forward` のハンドラは、API キーから呼び出し元の VASP を特定し、その VASP 用の代理送信アカウントを選ぶ。
4. ハンドラは [`services/gateway/src/domain/relay.ts:142`](../services/gateway/src/domain/relay.ts#L142) の `prepareForwardCall` を呼ぶ。この関数は依頼ごとに、呼び出し先がトークンか `AtomicSwap` の許可された関数であること、期限内であること、署名者がその VASP の所属であること、署名が正しいことを確かめる。依頼が 1 件なら `LedgerForwarder.execute`、複数なら `executeAll` の呼び出しデータを作る。
5. ハンドラは [`services/gateway/src/chain/relay.ts:122`](../services/gateway/src/chain/relay.ts#L122) の `simulate` で、この呼び出しを L2 で試しに実行する。失敗する見込みなら、受け付けずに `SIMULATION_REVERTED` を返す。
6. ハンドラは [`services/gateway/src/domain/admission.ts:389`](../services/gateway/src/domain/admission.ts#L389) の `acceptRelay` を呼ぶ。このとき、代理送信アカウントの鍵で L2 取引に署名する関数を渡す。`acceptRelay` は入口 A と同じ `submit` を呼ぶ。

### 受付証を発行する

7. `submit` は受付を 1 件ずつ順番に処理する。まず [`services/gateway/src/chain/sequencer.ts:38`](../services/gateway/src/chain/sequencer.ts#L38) の `senderState` で、L2 取引の送信者の nonce、残高、登録簿での発信資格を読む。
8. `submit` は、同じ取引や依頼を受付済みでないこと、手数料の上限が足りること、送信者が発信資格を持つこと、nonce が次の番号であること、残高が足りることを検査する。どれかを満たさなければ、[`services/gateway/src/db/store.ts:292`](../services/gateway/src/db/store.ts#L292) の `reject` が拒否理由を記録する。この場合、受付証は発行しない。
9. 検査を通ると、`submit` は受付証を作る。通番は直前の受付証に 1 を加えた値で、直前の受付証のハッシュも含める。Gateway の鍵で署名し、[`services/gateway/src/db/store.ts:252`](../services/gateway/src/db/store.ts#L252) の `append` が受付証と署名済み取引を受付ログに保存する。保存した取引は転送待ち（`queued`）になる。
10. 2 つのハンドラは、[`services/gateway/src/routes/gateway.ts:61`](../services/gateway/src/routes/gateway.ts#L61) の `waitForForwarding` で転送ループの結果を待ち、受付証を付けて応答する。

### 転送ループが Sequencer に送る

11. `runForwarder` は繰り返し、[`services/gateway/src/db/store.ts:396`](../services/gateway/src/db/store.ts#L396) の `queued` で転送待ちのうち通番が最も小さい取引を 1 件取り出す。`sendRawTransaction` で Sequencer に送り、[`services/gateway/src/db/store.ts:465`](../services/gateway/src/db/store.ts#L465) の `setForwardResult` で結果を保存する。Sequencer が受け取った後の処理はフロー 8 に続く。
12. `runForwarder` は各周回の最初に同期処理（[`services/gateway/src/index.ts:142`](../services/gateway/src/index.ts#L142)）を呼ぶ。同期処理は、[`services/gateway/src/chain/inclusion.ts:28`](../services/gateway/src/chain/inclusion.ts#L28) の `createInclusionTracker` が返す関数で新しい L2 ブロックを読む。[`services/gateway/src/db/store.ts:551`](../services/gateway/src/db/store.ts#L551) の `recordBlock` がブロック内の取引ハッシュを受付ログと突き合わせ、ブロック番号とブロック内の位置を記録する。
13. 同期処理は続けて、[`services/gateway/src/chain/commit.ts:38`](../services/gateway/src/chain/commit.ts#L38) の `createCommitter` が返す関数を呼ぶ。この関数は一定間隔ごとに、L2 に未記録の通番の範囲と末尾の受付証のハッシュを `ReceiptLog.commit` に渡す取引を作る。[`services/gateway/src/domain/admission.ts:403`](../services/gateway/src/domain/admission.ts#L403) の `acceptCommit` を通して同じ `submit` に渡すので、この取引も通番を持ち、転送ループで送られる。
14. L2 では [`contracts/src/ReceiptLog.sol:29`](../contracts/src/ReceiptLog.sol#L29) の `commit` が、送信者が Gateway であることと範囲が前回の続きであることを確かめ、末尾の通番とハッシュを記録する。監査（フロー 10）はこの記録を受付ログと照合する。

**テスト**　受付の単体テストは、同時に送信したときの通番とハッシュの連鎖を照合する。FIFO の E2E は、受付順と実際のブロック内の順序を比べる。 [`services/gateway/test/admission.test.ts:137`](../services/gateway/test/admission.test.ts#L137) · [`e2e/fifo.test.ts:75`](../e2e/fifo.test.ts#L75)

## 8. op-reth の取引検証とブロック構築

- **きっかけ**　Gateway の転送ループが Sequencer に取引を送る（フロー 7 の手順 11）。受け取るのは Sequencer の実行クライアントである op-reth。
- **エントリポイント**　3 つある。
  - 起動時の組み込み: [`op-reth/crates/node/src/node.rs:344`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/node.rs#L344) の `OpNode::components`。
  - 取引の受信: [`op-reth/crates/rpc/src/eth/transaction.rs:45`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/rpc/src/eth/transaction.rs#L45) の `OpEthApi::send_pool_transaction`。
  - ブロックの構築: [`op-reth/crates/payload/src/builder.rs:338`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L338) の `OpPayloadBuilder::try_build`。

改造版 op-reth の Rust コードは、このリポジトリではなく Optimism の fork にある。以下のリンクは、DevNet のビルドに使う固定コミットを指す。コミットは [`mise.toml:32`](../mise.toml#L32) で指定し、`chain-image` タスク（[`mise.toml:73`](../mise.toml#L73)）が [`chain/scripts/build-op-reth.sh`](../chain/scripts/build-op-reth.sh) でそのコミットを取得してイメージをビルドする。

改造の内容は、取引の送信者が登録簿で有効かどうかの検査を 2 か所に加えることである。1 か所目は取引をプールに入れるとき、2 か所目はブロックの中で取引を実行するときである。どちらも同じ `ledgera::sender_allowed` を呼ぶ。

```text
[起動] OpNode::components                          op-reth/crates/node/src/node.rs
└─ OpPoolBuilder::build_pool
   └─ KycValidatorWrapper::wrap → KycValidator     op-reth/crates/node/src/ledgera.rs

[取引の受信] OpEthApi::send_pool_transaction       op-reth/crates/rpc/src/eth/transaction.rs
└─ KycValidator::validate_transaction              op-reth/crates/node/src/ledgera.rs
   ├─ 標準の検証器 validate_one                    op-reth/crates/txpool/src/validator.rs
   └─ KycValidator::sender_allowed
      └─ ledgera::sender_allowed                   op-revm/src/ledgera.rs

[ブロックの構築] OpPayloadBuilder::try_build       op-reth/crates/payload/src/builder.rs
└─ build_payload → OpBuilder::build
   └─ execute_best_transactions
      └─ validate_against_state_and_deduct_caller  op-revm/src/handler.rs
         └─ ledgera::sender_allowed                op-revm/src/ledgera.rs
```

### 起動時に送信者の検査を組み込む

1. `OpNode::components` は、取引プールの検証器を包むものとして `KycValidatorWrapper` を指定する。
2. プールを作る [`op-reth/crates/node/src/node.rs:1541`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/node.rs#L1541) の `OpPoolBuilder::build_pool` は、標準の検証器と、状態を読むためのプロバイダを [`op-reth/crates/node/src/ledgera.rs:27`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/ledgera.rs#L27) の `KycValidatorWrapper::wrap` に渡す。`wrap` は両方を持つ `KycValidator` を返し、プールはこの検証器を使う。

### 受信した取引をプールに入れる

3. `send_pool_transaction` が取引をプールに渡すと、[`op-reth/crates/node/src/ledgera.rs:81`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/ledgera.rs#L81) の `KycValidator::validate_transaction` が検査を始める。
4. `validate_transaction` は最初に標準の検証器を呼ぶ。標準の検証器は [`op-reth/crates/txpool/src/validator.rs:222`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/txpool/src/validator.rs#L222) の `validate_one` で、nonce や残高などの通常の検査をする。これを通った取引について、[`op-reth/crates/node/src/ledgera.rs:59`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/ledgera.rs#L59) の `KycValidator::sender_allowed` を呼ぶ。
5. `KycValidator::sender_allowed` は最新ブロック時点の状態を開き、[`op-revm/src/ledgera.rs:41`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-revm/src/ledgera.rs#L41) の `ledgera::sender_allowed` に渡す。この関数は `KycRegistry` のストレージを直接読む。登録規則が有効なら、送信者の状態が `ACTIVE` であること、有効期限内であること、所属 VASP が有効であることを確かめる。許可されていなければ、op-reth は `SenderNotAllowed` を返して取引をプールに入れない。

### 候補を選び、ブロックの状態で実行する

6. ブロックの構築は、取引の受信とは別に始まる。`try_build` は [`op-reth/crates/payload/src/builder.rs:246`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L246) の `build_payload` を呼ぶ。`build_payload` は親ブロックの状態を開き、[`op-reth/crates/payload/src/builder.rs:451`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L451) の `OpBuilder::build` を呼ぶ。
7. `build` は、まず [`op-reth/crates/payload/src/builder.rs:1068`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L1068) の `execute_sequencer_transactions` で、L1 から取り込む Deposit などの指定された取引を実行する。次にプールから候補を取り出し、[`op-reth/crates/payload/src/builder.rs:1145`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L1145) の `execute_best_transactions` で順に実行する。
8. 取引を 1 件実行するたびに、[`op-revm/src/handler.rs:122`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-revm/src/handler.rs#L122) の `validate_against_state_and_deduct_caller` が `ledgera::sender_allowed` をもう一度呼ぶ。ここで読むのは、同じブロック内の先行取引を反映した状態である。プールに入った後で送信資格を失った取引は、`execute_best_transactions` が飛ばして次の候補に進む。L1 から取り込む Deposit にもこの検査がかかる。

**テスト**　op-reth の結合テストは、登録済みの送信者の取引がブロックに入り、未登録の送信者の取引がプールで拒否されることを確かめる。ブロックの実行で未登録の送信者の取引が拒否されることを確かめるテストもある。 [`op-reth/crates/node/tests/it/custom_pool/ledgera.rs:53`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/tests/it/custom_pool/ledgera.rs#L53) · [`op-reth/crates/node/tests/it/custom_pool/ledgera.rs:152`](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/tests/it/custom_pool/ledgera.rs#L152)

## 9. AML アラートと口座遮断

- **きっかけ**　3 段階ある。VASP が顧客への入金を検知する。VASP 管理者がアラートを見て遮断を申請する。コンソーシアムの構成員 3 人のうち 2 人が承認し、実行する。
- **エントリポイント**　段階ごとに 1 つある。
  - 検知: [`services/vasp/src/alerts.ts:296`](../services/vasp/src/alerts.ts#L296) にある AML ワーカーの `poll`。VASP の起動時に [`services/vasp/src/index.ts:128`](../services/vasp/src/index.ts#L128) で開始する。
  - 申請: [`services/vasp/src/http.ts:359`](../services/vasp/src/http.ts#L359) にある `POST /v1/admin/alerts/:id/request-freeze` のハンドラ。画面側は [`apps/web/src/management.tsx:642`](../apps/web/src/management.tsx#L642)。
  - 承認と実行: [`services/consortium/src/http.ts:96`](../services/consortium/src/http.ts#L96) にある `POST /v1/proposals/:id/approve` と `/execute` のハンドラ。画面側は [`apps/web/src/management.tsx:822`](../apps/web/src/management.tsx#L822)。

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
      └─ rawGateway.submit ──HTTP──▶ Gateway POST /rpc（フロー 7）
            └─ L2: ConsortiumSafe → KycRegistry.blockAccount
```

### 入金を検知する

1. `poll` は 5 秒おきに [`services/vasp/src/alerts.ts:236`](../services/vasp/src/alerts.ts#L236) の `evaluate` を呼ぶ。`evaluate` は、フロー 5 の手順 17 で保存した入金のうち未評価のものを取り出す。
2. `evaluate` は入金ごとに [`services/vasp/src/aml-rules.ts:31`](../services/vasp/src/aml-rules.ts#L31) の `amlFindings` を呼ぶ。送り手が顧客のとき、金額がしきい値以上なら `LARGE_AMOUNT`、受取人の氏名が監視リストにあれば `WATCHLIST` と判定する。該当した入金はアラートとして保存し、管理画面に表示する。

### VASP が遮断を申請する

3. 申請のハンドラは [`services/vasp/src/alerts.ts:291`](../services/vasp/src/alerts.ts#L291) の `freeze` を呼ぶ。`freeze` は申請の理由 ID をアラートに記録し、[`services/vasp/src/alerts.ts:178`](../services/vasp/src/alerts.ts#L178) の `synchronize` を経て [`services/vasp/src/alerts.ts:131`](../services/vasp/src/alerts.ts#L131) の `connect` を呼ぶ。
4. `connect` は、同じ申請がコンソーシアムに登録済みでないことを確かめ、コンソーシアムの `POST /v1/proposals` に `BLOCK_ACCOUNT`（口座の遮断）を申請する。リクエストには VASP の鍵で HTTP 署名を付ける。
5. コンソーシアムでは、[`services/consortium/src/http.ts:48`](../services/consortium/src/http.ts#L48) のハンドラが HTTP 署名を検証し、[`services/consortium/src/service.ts:396`](../services/consortium/src/service.ts#L396) の `create` を呼ぶ。`create` は [`services/consortium/src/proposals.ts:87`](../services/consortium/src/proposals.ts#L87) の `proposalCall` で `KycRegistry.blockAccount(アドレス, 理由 ID)` の呼び出しデータを作る。[`services/consortium/src/safe.ts:212`](../services/consortium/src/safe.ts#L212) の `identify` が、この呼び出しを `ConsortiumSafe` から実行するときの取引ハッシュを求める。`create` は申請を DB に保存する。VASP は、返ってきた申請 ID をアラートに記録する。

### 構成員が承認し、実行する

6. 承認と実行は別々の HTTP リクエストである。ハンドラは [`services/consortium/src/service.ts:427`](../services/consortium/src/service.ts#L427) の `approve` か [`services/consortium/src/service.ts:429`](../services/consortium/src/service.ts#L429) の `execute` を呼び、どちらも [`services/consortium/src/service.ts:239`](../services/consortium/src/service.ts#L239) の `mutate` に進む。
7. 承認のとき、`mutate` は [`services/consortium/src/safe.ts:394`](../services/consortium/src/safe.ts#L394) の `approve` を呼ぶ。`approve` は、Safe の `approveHash` を呼ぶ L2 取引に構成員の鍵で署名する。実行のとき、`mutate` は必要な人数（3 人中 2 人）の承認が L2 に記録されていることを確かめ、[`services/consortium/src/safe.ts:401`](../services/consortium/src/safe.ts#L401) の `execute` を呼ぶ。`execute` は、Safe の `execTransaction` を呼ぶ L2 取引に署名する。
8. `mutate` は署名済み取引を DB に保存し、[`services/consortium/src/service.ts:229`](../services/consortium/src/service.ts#L229) の `deliver` を呼ぶ。`deliver` は [`services/consortium/src/service.ts:169`](../services/consortium/src/service.ts#L169) の `reconcile` に進み、[`packages/shared/src/raw-gateway.ts:88`](../packages/shared/src/raw-gateway.ts#L88) の `submit` で Gateway の `POST /rpc` に送る（フロー 7）。結果を待ちきれなかった操作は、ワーカーである [`services/consortium/src/service.ts:452`](../services/consortium/src/service.ts#L452) の `poll` がやり直す。
9. 実行の取引が L2 に入ると、Safe が [`contracts/src/KycRegistry.sol:105`](../contracts/src/KycRegistry.sol#L105) の `blockAccount` を呼ぶ。呼び出せるのはコンソーシアムの Safe だけである。`blockAccount` は [`contracts/src/KycRegistry.sol:322`](../contracts/src/KycRegistry.sol#L322) の `_changeAccount` を通して、登録簿の状態を `BLOCKED` に書き換える。
10. VASP の AML ワーカーは [`services/vasp/src/alerts.ts:268`](../services/vasp/src/alerts.ts#L268) の `scanProposals` で申請の状態を照会する。申請が実行済みで、登録簿でも遮断されていれば、アラートを `frozen` にする。

### 遮断した口座の取引が拒否される箇所

登録簿の状態が `BLOCKED` になると、その口座に関わる取引は次の箇所で拒否される。未登録のアドレスも同じ箇所で拒否される。

| 箇所 | 検査する関数 | 検査の対象 |
| --- | --- | --- |
| Gateway の受付 | [`services/gateway/src/domain/admission.ts:231`](../services/gateway/src/domain/admission.ts#L231) の `submit`。`SENDER_NOT_ALLOWED` を返す | L2 取引の送信者 |
| op-reth のプールとブロック実行 | フロー 8 の `sender_allowed` | L2 取引の送信者 |
| 代理送信の実行 | [`contracts/src/LedgerForwarder.sol:32`](../contracts/src/LedgerForwarder.sol#L32) の `_execute`。`SignerNotAllowed` で失敗する | 依頼に署名した顧客 |
| 資産の移転 | [`contracts/src/LedgerToken.sol:157`](../contracts/src/LedgerToken.sol#L157) の `_update`。[`contracts/src/KycRegistry.sol:203`](../contracts/src/KycRegistry.sol#L203) の `isHolder` を読み、`AccountNotEligible` で失敗する | 送り手と受け手 |

顧客の送金は代理送信なので、L2 取引の送信者は代理送信アカウントになる。そのため、顧客本人の資格は `LedgerForwarder` と `LedgerToken` が検査する。

**テスト**　E2E は、未登録者からの送信、承認を省いた送金、2 名の承認による遮断と遮断後の送金失敗を確かめる。 [`e2e/scenes/scene4-enforcement.test.ts:34`](../e2e/scenes/scene4-enforcement.test.ts#L34) · [`e2e/scenes/scene1-5.test.ts:430`](../e2e/scenes/scene1-5.test.ts#L430) · [`e2e/scenes/scene1-5.test.ts:458`](../e2e/scenes/scene1-5.test.ts#L458)

## 10. 受付順の監査

- **きっかけ**　監査サービスが一定間隔で自動的に検査する。監査者が画面で再検査を指示することもできる。 [`apps/web/src/auditor.tsx:160`](../apps/web/src/auditor.tsx#L160)
- **エントリポイント**　2 つある。どちらも同じ `run` を呼ぶ。
  - 定期検査: [`services/auditor/src/run.ts:370`](../services/auditor/src/run.ts#L370) にあるワーカーの `poll`。起動時に [`services/auditor/src/index.ts:32`](../services/auditor/src/index.ts#L32) で開始する。
  - 再検査: [`services/auditor/src/http.ts:56`](../services/auditor/src/http.ts#L56) にある `POST /v1/fifo/run` のハンドラ。

```text
[ワーカー] poll ─────────────┐
[HTTP] POST /v1/fifo/run ────┴─ run → inspect    services/auditor/src/run.ts
   ├─ blocks（L2 のブロックを読む）              services/auditor/src/sources.ts
   ├─ scanReceipts ──HTTP──▶ Gateway GET /v1/log/head、GET /v1/log
   ├─ audit                                       services/auditor/src/checks.ts
   │  ├─ checkReceipt
   │  ├─ orderViolation
   │  └─ checkInclusion
   └─ AuditStore.persist                          services/auditor/src/db/store.ts
```

![監査ツールが Gateway の受付証と L2 のコミット、ブロック内の取引位置を照合する](figures/audit-evidence.drawio.svg)

1. [`services/auditor/src/run.ts:352`](../services/auditor/src/run.ts#L352) の `run` は、[`services/auditor/src/run.ts:227`](../services/auditor/src/run.ts#L227) の `inspect` を起動する。定期検査は前回の続きから、再検査は最初から調べる。
2. `inspect` は 2 種類の材料を集める。1 つは L2 のブロックで、[`services/auditor/src/sources.ts:125`](../services/auditor/src/sources.ts#L125) の `blocks` が取引の並びと `ReceiptLog` のコミットを読む。もう 1 つは受付証で、[`services/auditor/src/run.ts:43`](../services/auditor/src/run.ts#L43) の `scanReceipts` が Gateway の `GET /v1/log/head` と `GET /v1/log` から集める。
3. `inspect` は両方を [`services/auditor/src/checks.ts:315`](../services/auditor/src/checks.ts#L315) の `audit` に渡す。`audit` は次の検査をして、違反を一覧にする。

   | 検査 | 関数 | 見つける違反 |
   | --- | --- | --- |
   | 受付証の署名と連鎖 | [`services/auditor/src/checks.ts:130`](../services/auditor/src/checks.ts#L130) の `checkReceipt` | 署名者が Gateway でない、通番が飛んでいる、直前のハッシュとつながらない |
   | 取り込み順 | [`services/auditor/src/checks.ts:109`](../services/auditor/src/checks.ts#L109) の `orderViolation` | 通番が後の取引が、先の取引より前の位置に取り込まれている |
   | 取り込み状況 | [`services/auditor/src/checks.ts:222`](../services/auditor/src/checks.ts#L222) の `checkInclusion` | 期限までに取り込まれず、送信者の資格喪失や残高不足といった理由も確認できない |
   | 受付証の有無 | `audit` の本体 | L2 のブロックにあるのに受付証がない取引（L1 Deposit を除く） |
   | L2 のコミット | `audit` の本体 | `ReceiptLog` に記録された範囲やハッシュが受付証の連鎖と合わない |

4. `inspect` は結果を [`services/auditor/src/db/store.ts:112`](../services/auditor/src/db/store.ts#L112) の `AuditStore.persist` に渡す。監査 DB には受付証と取り込み位置、違反の証拠、どこまで監査したかが残る。
5. 監査画面は `GET /v1/fifo/violations` を呼ぶ。ハンドラ（[`services/auditor/src/http.ts:44`](../services/auditor/src/http.ts#L44)）は [`services/auditor/src/db/store.ts:342`](../services/auditor/src/db/store.ts#L342) の `listViolations` で記録済みの違反を返す。

**テスト**　監査の単体テストは、署名・通番・コミット・順序の不整合を個別に検出できることを確かめる。場面 6 の E2E は、順序を入れ替えた取引が違反として報告されることを確かめる。 [`services/auditor/test/checks.test.ts:101`](../services/auditor/test/checks.test.ts#L101) · [`e2e/scenes/scene6-audit.test.ts:146`](../e2e/scenes/scene6-audit.test.ts#L146)

## 11. アドレスの追跡と氏名の開示請求

- **きっかけ**　監査者が監査画面でアドレスを調べ、必要なら所属 VASP に氏名の開示を請求する。VASP 管理者が請求を承認すると、監査者に氏名が見える。 [`apps/web/src/auditor.tsx:341`](../apps/web/src/auditor.tsx#L341) · [`apps/web/src/auditor.tsx:350`](../apps/web/src/auditor.tsx#L350) · [`apps/web/src/management.tsx:703`](../apps/web/src/management.tsx#L703)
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

**テスト**　場面 6 の E2E は、開示の前後で応答が変わることを確かめる。 [`e2e/scenes/scene6-audit.test.ts:170`](../e2e/scenes/scene6-audit.test.ts#L170)

## 12. Sequencer の切替

- **きっかけ**　HA 構成で、ブロックを作っている Sequencer（リーダー）が止まり、別の Sequencer がリーダーになる。
- **エントリポイント**　フロー 7 の転送ループが各周回の最初に呼ぶ同期処理。[`services/gateway/src/index.ts:142`](../services/gateway/src/index.ts#L142) にある。HTTP のリクエストから始まるフローではない。

```text
[ループ] runForwarder → 同期処理               services/gateway/src/index.ts
├─ selectLeader                                 services/gateway/src/index.ts
│  └─ conductorCluster の関数 → probe → check   services/gateway/src/chain/conductor.ts
├─ 取り込み位置の記録（リーダーが替わったとき） services/gateway/src/chain/inclusion.ts
│  ├─ findAncestor
│  ├─ rewindBlocks / recordBlock                services/gateway/src/db/store.ts
│  └─ requeueAllUnobserved                      services/gateway/src/db/store.ts
└─ runForwarder に戻り、queued の取引を再送     services/gateway/src/chain/forwarder.ts
```

![HA 構成では 3 組の op-conductor が Raft でリーダーを選び、Gateway と op-batcher が追従する](figures/ha-topology.drawio.svg)

1. 同期処理は [`services/gateway/src/index.ts:57`](../services/gateway/src/index.ts#L57) の `selectLeader` を呼ぶ。`selectLeader` は、[`services/gateway/src/chain/conductor.ts:15`](../services/gateway/src/chain/conductor.ts#L15) の `conductorCluster` が返す関数から現在のリーダーを得る。
2. この関数は [`services/gateway/src/chain/conductor.ts:57`](../services/gateway/src/chain/conductor.ts#L57) の `probe` で状態を調べる。`probe` は 3 台の op-conductor それぞれに [`services/gateway/src/chain/conductor.ts:19`](../services/gateway/src/chain/conductor.ts#L19) の `check` を呼び、リーダーかどうか、稼働中か、正常かを問い合わせる。過半数が応答し、稼働中で正常なリーダーがちょうど 1 台のときだけ、その Sequencer を転送先に選ぶ。条件を満たさない間、Gateway は取引を転送しない。
3. リーダーが前回と異なると、同期処理は [`services/gateway/src/chain/inclusion.ts:28`](../services/gateway/src/chain/inclusion.ts#L28) の `createInclusionTracker` が返す関数を、リーダー交代を示す引数付きで呼ぶ。この関数は [`services/gateway/src/chain/inclusion.ts:38`](../services/gateway/src/chain/inclusion.ts#L38) の `findAncestor` で、Gateway が記録済みのブロックと新しいリーダーのブロックが一致する最後の位置を探す。食い違いがあれば [`services/gateway/src/db/store.ts:589`](../services/gateway/src/db/store.ts#L589) の `rewindBlocks` で記録を戻し、新しいリーダーのブロックから取り込み位置を記録し直す。
4. 新しいリーダーの先端まで追いつくと、[`services/gateway/src/db/store.ts:656`](../services/gateway/src/db/store.ts#L656) の `requeueAllUnobserved` が、転送済みなのにブロックに入っていない取引を転送待ち（`queued`）に戻す。
5. 転送ループはフロー 7 の手順 11 に戻り、転送待ちの取引を通番の小さい順に新しいリーダーへ送る。送るのは受付時に保存した署名済み取引そのものなので、受付証と取引ハッシュは変わらない。

**テスト**　リーダー選択の単体テストは、過半数を失ったときに転送先を選ばないことを確かめる。場面 7 の E2E は、リーダーの停止中に取引を送信し、切替後に取り込まれることを確かめる。 [`services/gateway/test/conductor.test.ts:4`](../services/gateway/test/conductor.test.ts#L4) · [`e2e/scenes/scene7-failover.test.ts:96`](../e2e/scenes/scene7-failover.test.ts#L96)

## 13. Indexer の取り込み

- **きっかけ**　L2 に新しいブロックができる。Indexer は画面や監査が検索しやすいように、L2 の履歴を自分の DB に写す。
- **エントリポイント**　ワーカーが 2 本ある。起動時に [`services/indexer/src/index.ts:91`](../services/indexer/src/index.ts#L91) で開始する。
  - 同期: [`services/indexer/src/sync.ts:119`](../services/indexer/src/sync.ts#L119) の `run`。
  - 失敗理由の分類: [`services/indexer/src/failures.ts:397`](../services/indexer/src/failures.ts#L397) の `run`。

```text
[ワーカー] indexerSync.run → sync               services/indexer/src/sync.ts
├─ newestCommon → IndexerStore.rewind（再編成のとき）
├─ block ──RPC──▶ L2                             services/indexer/src/rpc.ts
├─ IndexerStore.append                           services/indexer/src/db/store.ts
└─ finality → IndexerStore.updateFinality

[ワーカー] failureWorker.run → scan             services/indexer/src/failures.ts
└─ trace ──RPC──▶ L2 → deepestFailure
```

### 新しいブロックを取り込む

1. `run` は一定間隔で [`services/indexer/src/sync.ts:44`](../services/indexer/src/sync.ts#L44) の `sync` を呼ぶ。`sync` は、DB に保存済みの最後のブロックの次から順に、[`services/indexer/src/rpc.ts:178`](../services/indexer/src/rpc.ts#L178) の `block` で L2 のブロックを取得する。
2. `sync` は、取得したブロックの親ハッシュが直前のブロックと一致することを確かめ、[`services/indexer/src/db/store.ts:170`](../services/indexer/src/db/store.ts#L170) の `append` に渡す。`append` はブロックと取引を保存し、イベントから登録状態や残高の履歴も作る。

### 再編成があったら取り込み直す

![Indexer が L2 の分岐点まで戻り、新しいブロックを取り込む流れ](figures/indexer-reorg.drawio.svg)

3. `sync` は取り込みの前に、保存済みの最後のブロックのハッシュが L2 と一致することを確かめる。一致しなければ L2 が再編成されたと判断し、[`services/indexer/src/sync.ts:24`](../services/indexer/src/sync.ts#L24) の `newestCommon` で、DB と L2 のハッシュが一致する最後のブロックを探す。
4. `sync` は [`services/indexer/src/db/store.ts:80`](../services/indexer/src/db/store.ts#L80) の `rewind` で、そのブロックより後の記録を削除する。その後、手順 1 と同じ方法で新しいブロックを取り込む。VASP が自社の送金・入金履歴を巻き戻す処理は、フロー 5 の手順 18 にある。

### 確定の段階を記録する

![L2 ブロックの生成から L1 での確定まで](figures/block-finality.drawio.svg)

5. `sync` は 5 秒おきに [`services/indexer/src/rpc.ts:222`](../services/indexer/src/rpc.ts#L222) の `finality` を呼び、L1 に投稿されたデータから導出できる位置（`safe`）と、L1 で確定した位置（`finalized`）を得る。[`services/indexer/src/db/store.ts:266`](../services/indexer/src/db/store.ts#L266) の `updateFinality` が、保存済みのブロックのハッシュと照合して記録する。

### 失敗した取引の理由を調べる

6. もう 1 本のワーカーは [`services/indexer/src/failures.ts:287`](../services/indexer/src/failures.ts#L287) の `scan` を繰り返す。`scan` は、実行に失敗していて理由が未記録の取引を DB から取り出す。
7. `scan` は取引ごとに L2 の `debug_traceTransaction` を呼び、結果を [`services/indexer/src/failures.ts:49`](../services/indexer/src/failures.ts#L49) の `deepestFailure` に渡す。`deepestFailure` は、入れ子になった呼び出しのうち最も内側で失敗したものを探す。`scan` はそのエラーをコントラクトのエラー名に変換し、取引の行に理由を保存する。

**テスト**　同期の単体テストは、共通の祖先まで戻って新しいブロックを保存することを確かめる。 [`services/indexer/test/sync.test.ts:64`](../services/indexer/test/sync.test.ts#L64)

## 取引がどの段階にあるかを調べる

ある取引がいまどこまで進んだかを確かめたいときは、段階ごとに次の記録を見る。

| 確かめたいこと | 記録を残す関数 | 読み方 |
| --- | --- | --- |
| Gateway が受付を拒否したか | [`services/gateway/src/db/store.ts:292`](../services/gateway/src/db/store.ts#L292) の `reject`（フロー 7 の手順 8） | Gateway の `GET /v1/rejections`。ハンドラは [`services/gateway/src/routes/gateway.ts:218`](../services/gateway/src/routes/gateway.ts#L218) |
| Gateway が受け付けたか | [`services/gateway/src/db/store.ts:252`](../services/gateway/src/db/store.ts#L252) の `append`（フロー 7 の手順 9） | Gateway の `GET /v1/receipts/:txHash`。受付証があれば受付済み。L2 に入ったかどうかは分からない |
| 送金が L2 で成功したか | [`services/vasp/src/transfers.ts:69`](../services/vasp/src/transfers.ts#L69) の `resolveInclusion`（フロー 5 の手順 15） | VASP の送金の状態が `confirmed` か `failed` になる |
| 実行が失敗した理由 | [`services/indexer/src/failures.ts:287`](../services/indexer/src/failures.ts#L287) の `scan`（フロー 13 の手順 7） | Indexer の取引の行に理由が入る |
| ブロックがどこまで確定したか | [`services/indexer/src/db/store.ts:266`](../services/indexer/src/db/store.ts#L266) の `updateFinality`（フロー 13 の手順 5） | Indexer の `GET /v1/status` |
