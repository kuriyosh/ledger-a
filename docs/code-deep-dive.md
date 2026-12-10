# コードをたどる

## はじめに

この文書では、口座開設から送金・監査まで、機能ごとに関数の呼び出し順をたどります。番号付きの手順には呼び出し元と呼び出し先を示します。別のサービスへの HTTP リクエスト、ワーカーによる再開、L2 での実行には、その処理を担う側を明記しています。ファイル名の後ろの数字は参照行です。

## リポジトリの地図

| 場所 | 担当する処理 |
| --- | --- |
| [apps/web](../apps/web) | 顧客・事業者・監査者の画面と、各サービスへの HTTP 中継 |
| [services](../services) | VASP、Gateway、コンソーシアム、Indexer、監査、デモ操作、読み取り用 RPC |
| [contracts/src](../contracts/src) | 登録簿、トークン、代理送信、交換、トラベルルール、受付ログのコントラクト |
| [packages](../packages) | ABI、デプロイ設定、署名データの共通処理 |
| [chain](../chain) | チェーンの初期化、OP Stack・検証ノード・HA 構成の起動 |
| [e2e](../e2e) | デモの各場面を API 経由で確認するテスト |

画面から操作すると、Next.js の `handle` が `proxyApi` を呼びます。`proxyApi` はサービス名、パス、HTTP メソッドを照合し、対象 API にリクエストを転送します。以降は各サービスが受け取ったところから読みます。 [route.ts:7](../apps/web/app/api/%5Bservice%5D/%5B...segments%5D/route.ts#L7) → [api-proxy.ts:195](../apps/web/src/api-proxy.ts#L195) → [api-proxy.ts:267](../apps/web/src/api-proxy.ts#L267)

改造版 op-reth の実装は Optimism fork にあります。`chain-image` は `build-op-reth.sh` を起動し、設定で指定したコミットを取得してイメージをビルドします。 [mise.toml:32](../mise.toml#L32) · [mise.toml:73](../mise.toml#L73) → [build-op-reth.sh:17](../chain/scripts/build-op-reth.sh#L17)

## 口座開設と KYC 登録

口座開設の `POST /v1/customers` は、入力を検証して `store.createCustomer` を呼ぶ。VASP の DB に顧客番号と申請内容を保存し、審査待ちの顧客を返す。 [http.ts:115](../services/vasp/src/http.ts#L115) → [db/store.ts:119](../services/vasp/src/db/store.ts#L119)

管理者が別のリクエストで KYC を承認すると、次の順で L2 に登録する。

1. `POST /v1/admin/customers/:id/kyc/approve` のハンドラが、顧客 ID と操作名 `register` を `service.mutate` に渡す。 [http.ts:213](../services/vasp/src/http.ts#L213) → [customers.ts:89](../services/vasp/src/customers.ts#L89)
2. `mutate` は `store.prepareRegistry` を呼ぶ。同じ登録要求が DB にあればそれを返す。新規の要求では、次を順に行う。 [db/store.ts:245](../services/vasp/src/db/store.ts#L245)
   - ウォレットがなければ `vault.create` で顧客の鍵を生成し、アドレスと暗号化済みの鍵を保存する。 [db/store.ts:292](../services/vasp/src/db/store.ts#L292)
   - `prepareRegistry` が署名用コールバックを呼ぶ。コールバックは操作名・アドレス・有効期限を `chain.build` に渡す。`build` が `registerAccount` の呼び出しデータを組み立て、VASP の管理者鍵で署名する。 [db/store.ts:301](../services/vasp/src/db/store.ts#L301) → [customers.ts:95](../services/vasp/src/customers.ts#L95) → [chain.ts:122](../services/vasp/src/chain.ts#L122)
   - `prepareRegistry` が署名済み取引とハッシュを登録要求として保存し、`mutate` に返す。 [db/store.ts:312](../services/vasp/src/db/store.ts#L312)
3. `mutate` が登録要求を `processRequest` に渡す。レシートがまだなければ `gateway.submit` で署名済み取引を Gateway の RPC に送る。L2 で取引が実行されると、`KycRegistry.registerAccount` が所属 VASP・種別・状態・有効期限を記録する。 [customers.ts:98](../services/vasp/src/customers.ts#L98) → [customers.ts:54](../services/vasp/src/customers.ts#L54) → [raw-gateway.ts:88](../packages/shared/src/raw-gateway.ts#L88) · [KycRegistry.sol:138](../contracts/src/KycRegistry.sol#L138)
4. `processRequest` は L2 の結果を `store.settleRegistry` に渡す。成功時は顧客を `approved` に更新し、登録取引のハッシュとブロック位置を保存する。応答待ちが続いた場合は、ワーカーの `poll` が `recover` を呼び、DB の登録要求から `processRequest` を再開する。 [customers.ts:77](../services/vasp/src/customers.ts#L77) → [db/store.ts:324](../services/vasp/src/db/store.ts#L324) · [customers.ts:113](../services/vasp/src/customers.ts#L113) → [customers.ts:103](../services/vasp/src/customers.ts#L103)

結合テストでは、応答待ちの状態から再開しても、同じアドレスと取引ハッシュで承認されることを確かめる。 [kyc.integration.test.ts:91](../services/vasp/test/kyc.integration.test.ts#L91)

## tJPY の発行と自己勘定からの振替

1. **発行する。** VASP 管理画面が `POST /v1/treasury/:vasp/issue` を送る。ハンドラは `treasury.issue` を呼ぶ。`issue` が `transactions.submit` に渡すコールバックは、まず `requireTreasury` で自己勘定の登録を確認する。続いて `chain.mint` を呼ぶと、その中の `build` が発行体の鍵で取引に署名する。L2 での呼び出し先は `LedgerToken.mint`。 [demo-treasury.tsx:31](../apps/web/src/demo-treasury.tsx#L31) · [index.ts:211](../services/demo-tools/src/index.ts#L211) · [treasury.ts:103](../services/demo-tools/src/treasury.ts#L103) · [mint.ts:77](../services/demo-tools/src/mint.ts#L77) · [LedgerToken.sol:75](../contracts/src/LedgerToken.sol#L75)
2. **顧客に振り替える。** `POST /v1/treasury/:vasp/deposit` は `treasury.deposit → distribute → transactions.submit` と進む。`distribute` のコールバックが顧客の所属と自己勘定残高を確認し、トークンの `transfer` を自己勘定の鍵で署名する。その依頼を包む L2 取引を `chain.build` が組み立てる。L2 では `LedgerForwarder.execute` が依頼を検証して転送する。 [index.ts:229](../services/demo-tools/src/index.ts#L229) · [treasury.ts:238](../services/demo-tools/src/treasury.ts#L238) · [treasury.ts:109](../services/demo-tools/src/treasury.ts#L109) · [treasury.ts:150](../services/demo-tools/src/treasury.ts#L150) · [LedgerForwarder.sol:20](../contracts/src/LedgerForwarder.sol#L20)
3. **送信と結果の保存は両操作で共通。** 新規操作の場合、`transactions.submit` は上記のコールバックを実行し、署名済み取引とハッシュをデモ用 DB に保存する。続いて `settle` が `gateway.submit` で送信し、L2 のレシートに応じて状態とブロックハッシュを更新する。 [mint.ts:263](../services/demo-tools/src/mint.ts#L263) · [mint.ts:194](../services/demo-tools/src/mint.ts#L194)
4. **発行結果を表示する。** 発行体画面の照会先 `GET /v1/issuer/overview` は `treasury.issuerOverview` を呼ぶ。同じブロック時点の総供給量と各 VASP の自己勘定残高を読み、DB の発行履歴と合わせて返す。場面 1 の E2E で発行と振替の前後の残高を照合できる。 [index.ts:190](../services/demo-tools/src/index.ts#L190) · [treasury.ts:170](../services/demo-tools/src/treasury.ts#L170) · [scene1-5.test.ts:316](../e2e/scenes/scene1-5.test.ts#L316)

## 送金、トラベルルール、履歴

![送金側と受取側の VASP の間を流れる電文と、L2 に渡す署名付き承認](figures/travel-rule-data-flow.drawio.svg)

### 送金受付から受取 VASP の承認まで

1. **送付側で受け付ける。** `POST /v1/me/transfers` が `transfers.create` を呼ぶ。`transfers.create` はトークンの識別子をアドレスに変換し、`store.create` に保存を依頼する。ハンドラは HTTP 201 を返す。この時点の状態は `created`。 [http.ts:163](../services/vasp/src/http.ts#L163) · [transfers.ts:342](../services/vasp/src/transfers.ts#L342) · [db/transfers.ts:135](../services/vasp/src/db/transfers.ts#L135)
2. **ワーカーが送金を引き継ぐ。** `poll` が `sweep` を呼び、`sweep` が DB に残る未処理の送金を1件ずつ `route` に渡す。`route` は宛先の資格と承認の要否を確認する。VASP 間の顧客送金では `travelRule.begin → store.begin` が参照 ID 付きの電文を送付側に保存し、状態を `tr_pending` にする。 [transfers.ts:323](../services/vasp/src/transfers.ts#L323) · [transfers.ts:313](../services/vasp/src/transfers.ts#L313) · [transfers.ts:190](../services/vasp/src/transfers.ts#L190) · [travel-rules.ts:251](../services/vasp/src/travel-rules.ts#L251) · [db/travel-rules.ts:169](../services/vasp/src/db/travel-rules.ts#L169)
3. **受取側へ電文を送る。** 次の `route` は `travelRule.advance` を呼ぶ。`advance` は初回に `transmit` で受取側へ HTTP POST し、受領後は同じ参照 ID を使って GET で承認結果を照会する。受取側の POST ハンドラでは `receive → store.inbox` が電文と氏名照合の結果を保存する。 [transfers.ts:170](../services/vasp/src/transfers.ts#L170) · [travel-rules.ts:294](../services/vasp/src/travel-rules.ts#L294) · [http.ts:296](../services/vasp/src/http.ts#L296) · [travel-rules.ts:209](../services/vasp/src/travel-rules.ts#L209)
4. **受取側で承認する。** 管理者の承認リクエストから `decide → proof → signTravelRuleAttestation` と進む。`decide` は署名付き承認を DB に保存する。送付側の `advance` は照会結果の署名を `approved` で検証し、`store.advance` で状態を `tr_approved` にする。 [http.ts:345](../services/vasp/src/http.ts#L345) · [travel-rules.ts:243](../services/vasp/src/travel-rules.ts#L243) · [travel-rules.ts:82](../services/vasp/src/travel-rules.ts#L82) · [travel-rules.ts:319](../services/vasp/src/travel-rules.ts#L319) · [db/travel-rules.ts:199](../services/vasp/src/db/travel-rules.ts#L199)

### L2 への送信と履歴の照会

1. **代理送信を依頼する。** 送付側の次の `route` は `travelRule.approval` で署名付き承認を取り出す。`chain.plan → sign` が顧客鍵で代理送信依頼に署名し、`gateway.forward` が Gateway の `/relay/v1/forward` に送る。Gateway の受付証から取引ハッシュと通番を送金の行に保存する。 [transfers.ts:202](../services/vasp/src/transfers.ts#L202) · [transfer-chain.ts:134](../services/vasp/src/transfer-chain.ts#L134) · [transfer-gateway.ts:148](../services/vasp/src/transfer-gateway.ts#L148) · [transfers.ts:238](../services/vasp/src/transfers.ts#L238)
2. **L2 で移転する。** `LedgerToken.transferWithTravelRule` は `TravelRuleCompliance.consume` で承認を検証し、`_transfer` で残高を移す。成功時は参照 ID 付きのイベントを出す。承認が不要な同一 VASP 内の送金では `chain.plan` が通常の `transfer` を選ぶ。 [LedgerToken.sol:60](../contracts/src/LedgerToken.sol#L60) · [TravelRuleCompliance.sol:35](../contracts/src/TravelRuleCompliance.sol#L35) · [transfer-chain.ts:141](../services/vasp/src/transfer-chain.ts#L141)
3. **送付側と受取側が履歴を更新する。** 送付側では `route → resolveInclusion → confirm` が成功した送金にブロック位置を記録する。受取側の `sweep` は `track` を呼ぶ。`track` は `chain.events` で L2 の移転イベントを読み、その結果を `store.saveBlock` に渡して自社顧客の入金を保存する。 [transfers.ts:165](../services/vasp/src/transfers.ts#L165) · [transfers.ts:83](../services/vasp/src/transfers.ts#L83) · [transfers.ts:281](../services/vasp/src/transfers.ts#L281) · [db/transfers.ts:282](../services/vasp/src/db/transfers.ts#L282)
4. **管理画面で履歴を読む。** `GET /v1/admin/transfers → transfers.history → store.history` の順に自社の DB を照会する。応答には送金・入金の明細と次ページのカーソルが入る。 [http.ts:194](../services/vasp/src/http.ts#L194) · [transfers.ts:363](../services/vasp/src/transfers.ts#L363) · [db/transfers.ts:187](../services/vasp/src/db/transfers.ts#L187)

場面 3 の E2E は VASP 間の承認と着金を同じ参照 ID で照合する。履歴の結合テストではページをまたいだ取得も確認する。 [scene1-5.test.ts:391](../e2e/scenes/scene1-5.test.ts#L391) · [transfers.integration.test.ts:97](../services/vasp/test/transfers.integration.test.ts#L97)

## tJPY と tUSD の交換

![AtomicSwap が tJPY と tUSD を同じ取引で移転する](figures/atomic-swap.drawio.svg)

1. **見積もりを取る。** VASP A の `POST /v1/me/swaps/quote` は `quotes.acquire` を呼ぶ。`acquire` が VASP B の `POST /vasp/v1/rfq/quotes` に問い合わせると、受信側の `quotes.issue` が金額を計算し、自己勘定の鍵で見積もりに署名する。VASP A は署名を検証し、`store.quote` を呼んで見積もりを保存する。HTTP 応答には見積もり ID を含める。 [http.ts:233](../services/vasp/src/http.ts#L233) · [quotes.ts:134](../services/vasp/src/quotes.ts#L134) · [http.ts:284](../services/vasp/src/http.ts#L284) · [quotes.ts:122](../services/vasp/src/quotes.ts#L122) · [quotes.ts:202](../services/vasp/src/quotes.ts#L202)
2. **交換を依頼する。** `POST /v1/me/swaps` は見積もり ID を `swaps.submit` に渡す。`swaps.submit` は `SwapStore.submit` を呼び、実行できる依頼を DB 上で `submitted` にする。 [http.ts:256](../services/vasp/src/http.ts#L256) · [swaps.ts:182](../services/vasp/src/swaps.ts#L182) · [db/swaps.ts:108](../services/vasp/src/db/swaps.ts#L108)
3. **ワーカーが Gateway に送る。** VASP の `poll` が `swaps.sweep` を呼ぶ。`sweep` は未処理の行ごとに `process` を実行する。初回の `process` は `chain.plan` に、顧客による `approve` と `fill` の署名を依頼する。署名済みの2件を保存してから `gateway.forward` で Gateway に送り、応答の受付通番と取引ハッシュを交換の行に記録する。 [transfers.ts:328](../services/vasp/src/transfers.ts#L328) · [swaps.ts:201](../services/vasp/src/swaps.ts#L201) · [swaps.ts:138](../services/vasp/src/swaps.ts#L138) · [swap-chain.ts:41](../services/vasp/src/swap-chain.ts#L41) · [swaps.ts:160](../services/vasp/src/swaps.ts#L160)
4. **L2 で2通貨を移転する。** Gateway は2件を `LedgerForwarder.executeAll` の呼び出しにまとめる。L2 に取り込まれると、`executeAll` が `_execute` で `approve`、`AtomicSwap.fill` の順に実行する。`fill` は期限と署名を検査し、両方のトークンに `safeTransferFrom` を呼ぶ。両方が成功すると `Filled` を発行する。 [relay.ts:220](../services/gateway/src/domain/relay.ts#L220) · [LedgerForwarder.sol:25](../contracts/src/LedgerForwarder.sol#L25) · [AtomicSwap.sol:29](../contracts/src/AtomicSwap.sol#L29)
5. **結果を記録する。** 次回以降の `process` は取引ハッシュを見て `settle` を呼ぶ。`settle` は `chain.receipt` で見積もりに対応する `Filled` を照合する。取り込み先のブロックを確認すると、`confirm` が状態を `confirmed` に更新する。 [swaps.ts:123](../services/vasp/src/swaps.ts#L123) · [swaps.ts:55](../services/vasp/src/swaps.ts#L55) · [swap-chain.ts:94](../services/vasp/src/swap-chain.ts#L94) · [swaps.ts:61](../services/vasp/src/swaps.ts#L61)

**テスト**　`testForwarderBatchesApproveAndFill` は2つの呼び出しがまとめて成功することを確認する。場面 2 の E2E は期限切れの取引で両者の残高が変わらないことも確かめる。 [AtomicSwap.t.sol:156](../contracts/test/AtomicSwap.t.sol#L156) · [scene1-5.test.ts:331](../e2e/scenes/scene1-5.test.ts#L331)

## Gateway の受付から L2 取り込みまで

![署名済み取引と代理送信が Gateway の受付に集まり、L2 で実行される経路](figures/transaction-flow.drawio.svg)

1. **署名済み取引の入口。** `POST /rpc` は `accept` に取引データを渡す。`accept` は `decodeTransaction` で形式と署名を検査し、復元した取引を共通の `submit` に渡す。 [gateway.ts:135](../services/gateway/src/routes/gateway.ts#L135) · [admission.ts:379](../services/gateway/src/domain/admission.ts#L379)
2. **代理送信の入口。** `POST /relay/v1/forward` は `prepareForwardCall` で顧客の署名付き依頼を検査し、Forwarder に渡すデータを作る。続いて `chain.simulate` を呼ぶ。受付に進む場合は `admission.acceptRelay` が代理送信用の署名関数と依頼の情報を同じ `submit` に渡す。 [relay.ts:88](../services/gateway/src/routes/relay.ts#L88) · [relay.ts:127](../services/gateway/src/routes/relay.ts#L127) · [admission.ts:389](../services/gateway/src/domain/admission.ts#L389)
3. **受付を記録する。** `submit` は `store.serialize` の中で `chain.senderState` と `ledger.history` を呼ぶ。送信資格、nonce、残高などを確認し、直前の受付通番に 1 を加える。`signReceipt` で署名し、`ledger.append` で受付証と署名済み取引を同じ受付ログに保存する。 [admission.ts:248](../services/gateway/src/domain/admission.ts#L248) · [admission.ts:281](../services/gateway/src/domain/admission.ts#L281) · [admission.ts:336](../services/gateway/src/domain/admission.ts#L336) · [db/store.ts:252](../services/gateway/src/db/store.ts#L252)
4. **別のループが転送する。** `runForwarder` は `store.queued` で次の取引を取得し、`client.sendRawTransaction` で Sequencer に送る。`store.setForwardResult` で転送結果を保存する。HTTP 側の `waitForForwarding` はこの結果を待つ。 [forwarder.ts:101](../services/gateway/src/chain/forwarder.ts#L101) · [db/store.ts:396](../services/gateway/src/db/store.ts#L396) · [forwarder.ts:140](../services/gateway/src/chain/forwarder.ts#L140) · [gateway.ts:61](../services/gateway/src/routes/gateway.ts#L61)
5. **ブロック内の位置を記録する。** 転送ループが呼ぶ `synchronize` は `createInclusionTracker` が返す関数。新しいブロックの取引ハッシュを `store.recordBlock` に渡し、受付ログの該当行にブロック番号とブロック内の位置を記録する。 [index.ts:124](../services/gateway/src/index.ts#L124) · [inclusion.ts:116](../services/gateway/src/chain/inclusion.ts#L116) · [db/store.ts:551](../services/gateway/src/db/store.ts#L551)
6. **受付ログを監査できる形で L2 に記録する。** 同期後に呼ぶ `commit` は、周期が来ると未記録の通番範囲と末尾ハッシュを取得する。`admission.acceptCommit` に専用の取引を渡し、通常の転送ループに載せる。L2 では `ReceiptLog.commit` がこの範囲とハッシュを記録する。 [index.ts:152](../services/gateway/src/index.ts#L152) · [commit.ts:88](../services/gateway/src/chain/commit.ts#L88) · [commit.ts:105](../services/gateway/src/chain/commit.ts#L105) · [ReceiptLog.sol:29](../contracts/src/ReceiptLog.sol#L29)

**テスト**　受付の単体テストは同時送信時の通番とハッシュ連鎖を照合する。FIFO の E2E は受付順と実際のブロック内の順序を比較する。 [admission.test.ts:137](../services/gateway/test/admission.test.ts#L137) · [fifo.test.ts:75](../e2e/fifo.test.ts#L75)

## op-reth の取引検証とブロック構築

Gateway の `runForwarder` が署名済み取引を送ると、Sequencer の実行クライアントである op-reth が受け取る。以下の Rust コードは、DevNet のビルドに使う Optimism fork の固定コミットを参照している。 [forwarder.ts:101](../services/gateway/src/chain/forwarder.ts#L101) · [mise.toml:32](../mise.toml#L32)

### 起動時に送信者の検査を組み込む

1. `OpNode::components` は `standard_pool_builder().with_validator_wrapper(KycValidatorWrapper)` を呼び、取引プールに使う検証器を指定する。 [node.rs:352](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/node.rs#L352)
2. プールを構築する `OpPoolBuilder::build_pool` は、標準の `OpTransactionValidator` と状態の読み取りに使うプロバイダを `wrap` に渡す。`KycValidatorWrapper::wrap` が両者を持つ `KycValidator` を返し、その検証器を使ってプールが作られる。 [node.rs:1541](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/node.rs#L1541) → [node.rs:1619](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/node.rs#L1619) → [ledgera.rs:32](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/ledgera.rs#L32) · [node.rs:1630](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/node.rs#L1630)

### 受信した取引をプールに入れる

1. DevNet のローカルプールへの入口は `OpEthApi::send_pool_transaction`。この関数が `pool.add_transaction` に取引を渡すと、登録済みの `KycValidator::validate_transaction` が検査を始める。 [transaction.rs:45](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/rpc/src/eth/transaction.rs#L45) → [transaction.rs:75](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/rpc/src/eth/transaction.rs#L75) → [ledgera.rs:81](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/ledgera.rs#L81)
2. `KycValidator` は最初に `inner.validate_transaction` を呼ぶ。標準の検証器は `validate_one` から `validate_one_with_state` に進む。標準検査を通った取引について、`KycValidator` が自身の `sender_allowed` を呼ぶ。 [ledgera.rs:86](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/ledgera.rs#L86) → [validator.rs:479](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/txpool/src/validator.rs#L479) → [validator.rs:227](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/txpool/src/validator.rs#L227) · [ledgera.rs:91](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/ledgera.rs#L91)
3. `KycValidator::sender_allowed` は最新ヘッダーと同じハッシュの状態を読み、op-revm の `ledgera::sender_allowed` に渡す。登録規則が有効な通常の顧客取引では、送信者の状態・有効期限・所属 VASP の状態を照合する。許可されていなければ、op-reth は `SenderNotAllowed` を含む `Invalid` を返す。 [ledgera.rs:67](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/ledgera.rs#L67) → [ledgera.rs:69](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/ledgera.rs#L69) → [op-revm の ledgera.rs:60](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-revm/src/ledgera.rs#L60) · [ledgera.rs:95](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/ledgera.rs#L95)

### 候補を選び、ブロックの状態で実行する

1. ブロック構築は別の処理で始まる。`OpPayloadBuilder::try_build` は取引候補を取得する関数を `build_payload` に渡す。`build_payload` は親ブロックの状態を開き、`OpBuilder::build` を呼ぶ。 [builder.rs:344](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L344) → [builder.rs:268](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L268) → [builder.rs:275](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L275)
2. `build` はまず `execute_sequencer_transactions` でペイロード属性に指定された取引を実行する。プールの取引を含める場合は、既定の `best_transactions` が `pool.best_transactions_with_attributes` から候補を取り出す。`execute_best_transactions` は候補を順に読み、`execute_transaction_with_result_closure` に渡す。 [builder.rs:497](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L497) · [builder.rs:756](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L756) · [builder.rs:503](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L503) → [builder.rs:1243](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L1243)
3. 実行時は、op-revm の `validate_against_state_and_deduct_caller` が `sender_allowed` をもう一度呼ぶ。ここで読むのは、そのブロック内の先行取引を反映した状態である。プール由来の通常取引が送信資格を失っていれば、op-reth のビルダーはその取引を飛ばし、次の候補へ進む。L1 Deposit にも実行時の検査が適用される。 [handler.rs:132](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-revm/src/handler.rs#L132) · [builder.rs:1247](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L1247) → [builder.rs:1260](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/payload/src/builder.rs#L1260)

op-reth の結合テストでは、RPC に送った登録済み取引がブロックに入り、未登録取引はプールで拒否されることを確かめる。ブロック実行器に未登録者の取引を渡して拒否を確認するテストもある。 [custom_pool/ledgera.rs:53](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/tests/it/custom_pool/ledgera.rs#L53) · [custom_pool/ledgera.rs:152](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/tests/it/custom_pool/ledgera.rs#L152)

## 規則違反の拒否と口座遮断

### 取引を拒否する箇所

1. Gateway の `submit` は `chain.senderState` で送信者の登録状態を読む。発信資格を欠く場合は、受付証を発行する前に `SENDER_NOT_ALLOWED` を返す。 [admission.ts:281](../services/gateway/src/domain/admission.ts#L281) · [sequencer.ts:38](../services/gateway/src/chain/sequencer.ts#L38) · [admission.ts:315](../services/gateway/src/domain/admission.ts#L315)
2. プール受付時は最新ヘッダー時点の状態で送信者を検査する。ブロック実行時は、その取引を実行する直前の状態で再検査する。 [op-reth の取引検証とブロック構築](#op-reth-の取引検証とブロック構築)
3. 代理送信では `LedgerForwarder.execute` が `_execute` を呼び、`registry.isActive(request.from)` で元の署名者を検査する。遮断された顧客の署名はここで `SignerNotAllowed` になる。署名者が検査を通っても、通常のトークン送金では `LedgerToken._update` が送受信者に `_requireHolder` を呼び、`KycRegistry.isHolder` で保有資格を確認する。 [LedgerForwarder.sol:20](../contracts/src/LedgerForwarder.sol#L20) · [LedgerForwarder.sol:32](../contracts/src/LedgerForwarder.sol#L32) · [LedgerToken.sol:171](../contracts/src/LedgerToken.sol#L171) · [LedgerToken.sol:189](../contracts/src/LedgerToken.sol#L189) · [KycRegistry.sol:203](../contracts/src/KycRegistry.sol#L203)

### AML アラートから口座を遮断する

1. VASP の `POST /v1/admin/alerts/:id/request-freeze` は `alerts.freeze` を呼ぶ。`freeze` は申請の準備を DB に記録し、`synchronize` を呼ぶ。`synchronize` の先で `connect` が既存申請を確認し、新規の場合は署名付き HTTP リクエストで `BLOCK_ACCOUNT` をコンソーシアムに申請する。 [VASP の http.ts:359](../services/vasp/src/http.ts#L359) · [alerts.ts:291](../services/vasp/src/alerts.ts#L291) · [alerts.ts:178](../services/vasp/src/alerts.ts#L178) · [alerts.ts:151](../services/vasp/src/alerts.ts#L151)
2. コンソーシアムの `POST /v1/proposals` は署名を検証し、`service.create` を呼ぶ。`create` は `proposalCall` で登録簿の `blockAccount` の呼び出しデータを作り、`chain.identify` で Safe の取引ハッシュを求める。`rows.create` が申請を保存し、応答を受けた VASP がアラートに申請 ID を記録する。 [コンソーシアムの http.ts:65](../services/consortium/src/http.ts#L65) · [service.ts:396](../services/consortium/src/service.ts#L396) · [proposals.ts:87](../services/consortium/src/proposals.ts#L87) · [safe.ts:212](../services/consortium/src/safe.ts#L212) · [alerts.ts:175](../services/vasp/src/alerts.ts#L175)
3. 承認と実行は個別の HTTP リクエストで行う。`service.approve` と `service.execute` はどちらも `mutate` を呼ぶ。承認時は `chain.approve` が Safe の `approveHash` を呼ぶ取引に署名する。2 名の承認が揃った後、実行を要求すると、`chain.execute` が `execTransaction` を呼ぶ取引に署名する。 [http.ts:96](../services/consortium/src/http.ts#L96) · [service.ts:427](../services/consortium/src/service.ts#L427) · [service.ts:334](../services/consortium/src/service.ts#L334) · [safe.ts:394](../services/consortium/src/safe.ts#L394)
4. `mutate` は署名済みの操作を DB に保存し、`deliver` を呼ぶ。`deliver` は `reconcile` を呼び、未取り込みの取引を `gateway.submit` に渡す。実行取引が L2 に入ると、Safe から呼ばれた `KycRegistry.blockAccount` は `_changeAccount` → `_writeAccount` の順に処理する。登録簿に `BLOCKED` が記録され、`AccountUpdated` が出る。 [service.ts:342](../services/consortium/src/service.ts#L342) · [service.ts:229](../services/consortium/src/service.ts#L229) · [service.ts:169](../services/consortium/src/service.ts#L169) · [KycRegistry.sol:105](../contracts/src/KycRegistry.sol#L105) · [KycRegistry.sol:322](../contracts/src/KycRegistry.sol#L322) · [KycRegistry.sol:339](../contracts/src/KycRegistry.sol#L339)

E2E では、未登録者からの送信、承認を省いた送金、2 名の承認による遮断と遮断後の送金失敗を確認する。 [scene4-enforcement.test.ts:34](../e2e/scenes/scene4-enforcement.test.ts#L34) · [scene1-5.test.ts:430](../e2e/scenes/scene1-5.test.ts#L430) · [scene1-5.test.ts:458](../e2e/scenes/scene1-5.test.ts#L458)

## 受付順の監査と情報開示

### 受付証と L2 の取り込み順を照合する

![監査ツールが Gateway の受付証と L2 のコミット、ブロック内の取引位置を照合する](figures/audit-evidence.drawio.svg)

1. 手動の再検査では `POST /v1/fifo/run` が `run(true)` を呼ぶ。定期監査は `poll` から `run()` を呼ぶ。どちらも `run` が `inspect` を起動する。 [http.ts:56](../services/auditor/src/http.ts#L56) · [run.ts:352](../services/auditor/src/run.ts#L352) · [run.ts:370](../services/auditor/src/run.ts#L370)
2. `inspect` は `source.blocks` で L2 のブロックを読み、`scanReceipts` から Gateway の `head` と `page` を呼んで受付証を集める。両方を `audit` に渡すと、受付証の署名・ハッシュ連鎖、L2 上のコミット、各取引の取り込み位置を検証する。通番順に隣り合う取り込み済み取引は `orderViolation` で比較する。 [run.ts:268](../services/auditor/src/run.ts#L268) · [run.ts:43](../services/auditor/src/run.ts#L43) · [run.ts:291](../services/auditor/src/run.ts#L291) · [checks.ts:388](../services/auditor/src/checks.ts#L388)
3. `inspect` は監査結果を `AuditStore.persist` に渡す。監査 DB には受付証と取り込み位置、違反の証拠、監査済みの位置が残る。監査画面が `GET /v1/fifo/violations` を呼ぶと、`store.listViolations` が記録済みの違反を返す。 [run.ts:333](../services/auditor/src/run.ts#L333) · [db/store.ts:112](../services/auditor/src/db/store.ts#L112) · [http.ts:44](../services/auditor/src/http.ts#L44)

### アドレスを追跡し、所属 VASP に氏名の開示を請求する

1. `GET /v1/trace/:address` は `readRegistry` で Indexer の登録情報を引く。同じアドレスの残高と移転履歴を `request` で並列に取得する。 [trace.ts:187](../services/auditor/src/trace.ts#L187) · [trace.ts:158](../services/auditor/src/trace.ts#L158)
2. `POST /v1/disclosures` は `readRegistry` と `target` で所属 VASP の接続先を決める。`request` が VASP の `POST /vasp/v1/disclosure-requests` を呼び、受信側の `store.create` が請求を保存する。監査側は受け取った VASP の請求 ID を自分の DB に記録する。 [trace.ts:226](../services/auditor/src/trace.ts#L226) · [disclosures.ts:164](../services/vasp/src/disclosures.ts#L164) · [trace.ts:253](../services/auditor/src/trace.ts#L253)
3. VASP 管理者の承認リクエストは `store.decide` を呼ぶ。`decide` は `registered` で顧客を検索し、承認時の氏名と顧客 ID を VASP の請求レコードに保存する。 [disclosures.ts:189](../services/vasp/src/disclosures.ts#L189) · [disclosures.ts:113](../services/vasp/src/disclosures.ts#L113) · [disclosures.ts:131](../services/vasp/src/disclosures.ts#L131)
4. 監査画面が `GET /v1/disclosures/:id` で結果を照会すると、監査サービスは VASP の照会 API を呼び直す。VASP の `store.get` は `result` で応答を作る。承認済みの場合、監査サービスは受け取った氏名を画面に返す。監査 DB に書き戻すのは請求の状態だけである。 [trace.ts:277](../services/auditor/src/trace.ts#L277) · [disclosures.ts:173](../services/vasp/src/disclosures.ts#L173) · [disclosures.ts:44](../services/vasp/src/disclosures.ts#L44) · [trace.ts:301](../services/auditor/src/trace.ts#L301)

順序逆転の証拠と開示前後の応答は場面 6 の E2E で確認できる。監査の単体テストでは、署名やコミットの不整合も個別に検証する。 [scene6-audit.test.ts:146](../e2e/scenes/scene6-audit.test.ts#L146) · [scene6-audit.test.ts:170](../e2e/scenes/scene6-audit.test.ts#L170) · [checks.test.ts:101](../services/auditor/test/checks.test.ts#L101)

## Sequencer の切替

1. **リーダーを特定する。** HA 構成では、転送ループの同期処理が `selectLeader` を呼ぶ。`selectLeader` は `conductorCluster` が返す関数から最新の状態を得る。状態の更新時、`probe` は各ノードに対して `check` を呼ぶ。過半数が応答し、稼働中で正常なリーダーが1台なら、その RPC を選ぶ。 [index.ts:143](../services/gateway/src/index.ts#L143) · [index.ts:57](../services/gateway/src/index.ts#L57) · [conductor.ts:70](../services/gateway/src/chain/conductor.ts#L70) · [conductor.ts:57](../services/gateway/src/chain/conductor.ts#L57)
2. **新しいリーダーのブロックと照合する。** リーダー ID が前回と異なると、同期処理は `synchronize(true)` を呼ぶ。`findAncestor` が保存済みのブロックとの共通祖先を探す。分岐があれば `store.rewindBlocks` で戻し、`store.recordBlock` で新しい側の取引を照合する。 [index.ts:144](../services/gateway/src/index.ts#L144) · [inclusion.ts:87](../services/gateway/src/chain/inclusion.ts#L87) · [inclusion.ts:116](../services/gateway/src/chain/inclusion.ts#L116)
3. **未取り込みの取引を再送する。** 同期が追いつくと、`store.requeueAllUnobserved` が転送済み・未取り込みの行を `queued` に戻す。続いて `runForwarder` が `store.queued` で同じ通番の行を読み、元の署名済み取引を再送する。送信直前にもリーダー ID を照合する。 [inclusion.ts:128](../services/gateway/src/chain/inclusion.ts#L128) · [db/store.ts:656](../services/gateway/src/db/store.ts#L656) · [forwarder.ts:96](../services/gateway/src/chain/forwarder.ts#L96) · [index.ts:68](../services/gateway/src/index.ts#L68)

**テスト**　リーダー選択の単体テストは、過半数を失ったときに転送先を選ばないことを確認する。場面 7 の E2E はリーダー停止中に取引を送信し、切替後の取り込みを検証する。 [conductor.test.ts:4](../services/gateway/test/conductor.test.ts#L4) · [scene7-failover.test.ts:96](../e2e/scenes/scene7-failover.test.ts#L96)

## 受付、実行結果、確定を見分ける

![L2 ブロックの生成から L1 での確定まで](figures/block-finality.drawio.svg)

| 確認したいこと | 実装でたどる記録 |
| --- | --- |
| Gateway が受付を拒否したか | 事前検査で `AdmissionError` が返ると `submit` が `store.reject` を呼ぶ。拒否理由は `rejections` に残り、`GET /v1/rejections` で読める。 [admission.ts:373](../services/gateway/src/domain/admission.ts#L373) → [db/store.ts:292](../services/gateway/src/db/store.ts#L292) · [gateway.ts:218](../services/gateway/src/routes/gateway.ts#L218) |
| 受付済みか | `submit` が受付通番を割り当て、署名した受付証を `ledger.append` に渡す。`append` は `logEntries` に保存する。この時点で分かるのは Gateway が引き受けたところまで。 [admission.ts:337](../services/gateway/src/domain/admission.ts#L337) → [db/store.ts:252](../services/gateway/src/db/store.ts#L252) |
| 送金が L2 で成功したか | VASP の `resolveInclusion` が取引の実行結果を読み、`confirm` を呼ぶ。追跡中のブロックに移転イベントがあれば、送金履歴を `confirmed` にする。実行に失敗した署名付き依頼は、確定済みの nonce や期限から再実行の余地も確認する。 [transfers.ts:103](../services/vasp/src/transfers.ts#L103) → [transfers.ts:83](../services/vasp/src/transfers.ts#L83) · [transfers.ts:124](../services/vasp/src/transfers.ts#L124) |
| 実行が失敗した理由は何か | Indexer の `failureWorker` が `scan` で失敗取引を調べる。通常の取引では `rpc.trace` の結果を `deepestFailure` に渡し、エラーをデコードして取引の行に理由を保存する。 [failures.ts:340](../services/indexer/src/failures.ts#L340) → [failures.ts:49](../services/indexer/src/failures.ts#L49) · [failures.ts:359](../services/indexer/src/failures.ts#L359) |
| ブロックがどこまで確定したか | Indexer の `sync` が `rpc.finality` を呼び、観測した `safe` と `finalized` の位置を得る。`store.updateFinality` が保存済みブロックのハッシュと照合し、確定段階を記録する。 [sync.ts:88](../services/indexer/src/sync.ts#L88) → [rpc.ts:222](../services/indexer/src/rpc.ts#L222) · [db/store.ts:266](../services/indexer/src/db/store.ts#L266) |

## 再編成後に履歴を取り込み直す

![Indexer が L2 の分岐点まで戻り、新しいブロックを取り込む流れ](figures/indexer-reorg.drawio.svg)

Indexer と VASP は、それぞれの DB でブロックを追跡する。

1. **Indexer の分岐検出。** 同期ループの `run` が `sync` を呼ぶ。保存済みの先端が L2 と一致しなければ、`sync` は `newestCommon` を呼び、両方でハッシュが一致する最後のブロックを探す。 [sync.ts:122](../services/indexer/src/sync.ts#L122) → [sync.ts:55](../services/indexer/src/sync.ts#L55) → [sync.ts:24](../services/indexer/src/sync.ts#L24)
2. **Indexer の再取り込み。** `sync` が `store.rewind` を呼び、分岐後のブロックを削除する。次に `rpc.block` で新しいブロックを順に取得し、親ハッシュを確かめて `store.append` に渡す。 [sync.ts:59](../services/indexer/src/sync.ts#L59) → [db/store.ts:80](../services/indexer/src/db/store.ts#L80) · [sync.ts:73](../services/indexer/src/sync.ts#L73) → [db/store.ts:170](../services/indexer/src/db/store.ts#L170)
3. **VASP の送金・入金履歴。** VASP のワーカーは `sweep` から `track` を呼ぶ。`track` は分岐を見つけると送金 DB の `rewind` を呼ぶ。取り消されたブロックの入金は `reorged`、追跡対象の出金は `submitted` に戻る。`track` は新しいブロックのイベントを `saveBlock` に渡す。 [transfers.ts:295](../services/vasp/src/transfers.ts#L295) → [transfers.ts:269](../services/vasp/src/transfers.ts#L269) → [db/transfers.ts:410](../services/vasp/src/db/transfers.ts#L410) · [transfers.ts:284](../services/vasp/src/transfers.ts#L284)

テストでは、Indexer が共通の祖先まで戻って新しいブロックを保存することと、VASP が入金の状態を巻き戻すことを確認できる。 [sync.test.ts:64](../services/indexer/test/sync.test.ts#L64) · [transfers.integration.test.ts:126](../services/vasp/test/transfers.integration.test.ts#L126)
