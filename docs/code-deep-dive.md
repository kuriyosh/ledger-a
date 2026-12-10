# コードをたどる

## はじめに

口座開設、発行、送金、交換、監査の実装をたどるための案内です。各節に API の入口、主な関数、結果の記録先、対応するテストを載せます。業務要件は [概要](overview.md)、サービスの分担は [アーキテクチャ](architecture.md)、画面の操作は [デモ](demo.md) を参照してください。

## リポジトリの地図

| 場所 | 読めるもの |
| --- | --- |
| [`apps/web/`](../apps/web) | 役割ごとの画面。ブラウザからの API リクエストは [Next.js の Route Handler](../apps/web/app/api/%5Bservice%5D/%5B...segments%5D/route.ts) が各サービスに中継する |
| [`services/`](../services) | VASP、Gateway、コンソーシアム、Indexer、監査、デモ操作、読み取り用 RPC プロキシ |
| [`contracts/src/`](../contracts/src) | 登録簿、トークン、代理送信、交換、トラベルルール、受付ログのコントラクト |
| [`packages/`](../packages) | ABI、デプロイ設定の読み込み、署名データなどの共通コード |
| [`chain/`](../chain) | チェーンの初期化、OP Stack の起動、検証ノードと HA 構成 |
| [`e2e/`](../e2e) | デモの場面を API 経由で検証するテスト |

改造版 op-reth のソースは Optimism fork にあります。`OPTIMISM_FORK_REPO` と `OPTIMISM_FORK_COMMIT` がビルド対象を指定し、`chain-image` タスクがそのコミットからイメージを作ります。 [Optimism fork](https://github.com/kuriyosh/optimism/tree/5eb01bea9da7a33707bf4b90ca679b51c597eee8) · [`mise.toml`](../mise.toml) · [ビルドスクリプト](../chain/scripts/build-op-reth.sh)

## 口座開設と KYC 登録

- **入口** — VASP の `POST /v1/customers` で申請し、管理者が `POST /v1/admin/customers/:id/kyc/approve` で承認する。 [VASP の HTTP ルート](../services/vasp/src/http.ts)
- **処理と記録** — `customerService.mutate` が登録要求を VASP の DB に記録する。VASP の管理者鍵で署名した `registerAccount` の取引を Gateway 経由で送り、実行結果を DB に反映する。氏名などの顧客情報と暗号化した顧客鍵は VASP の DB に保存する。L2 の登録簿には顧客のアドレス、所属 VASP、種別、状態、有効期限を記録する。 [顧客サービス](../services/vasp/src/customers.ts) · [取引の組み立て](../services/vasp/src/chain.ts) · [VASP の DB](../services/vasp/src/db/store.ts) · [`KycRegistry`](../contracts/src/KycRegistry.sol)
- **テスト** — 口座の承認と登録結果を検証する。 [KYC 結合テスト](../services/vasp/test/kyc.integration.test.ts) · [場面 1](../e2e/scenes/scene1-5.test.ts)

## tJPY の発行と自己勘定からの振替

- **入口** — VASP 管理画面から、デモサービスの `POST /v1/treasury/:vasp/issue` と `POST /v1/treasury/:vasp/deposit` を呼ぶ。 [VASP 管理画面](../apps/web/src/management.tsx) · [デモサービスの HTTP ルート](../services/demo-tools/src/index.ts)
- **処理と記録** — `treasuryService` の `issue` は、発行体の署名で `LedgerToken.mint` を実行する。入金時は VASP の自己勘定が署名し、`LedgerForwarder` 経由で自社の顧客へ振り替える。デモサービスは各操作と取引ハッシュを DB に記録し、発行体画面の発行履歴に使う。総供給量と自己勘定残高は同じブロックの状態を読む。 [発行・振替サービス](../services/demo-tools/src/treasury.ts) · [取引の記録](../services/demo-tools/src/mint.ts) · [`LedgerToken`](../contracts/src/LedgerToken.sol)
- **テスト** — 発行で総供給量が増え、振替では残高だけが移ることを確認する。 [場面 1](../e2e/scenes/scene1-5.test.ts)

## 送金、トラベルルール、履歴

![トラベルルールの電文は VASP 間で交換し、署名付き承認と参照 ID を L2 の処理に使う](figures/travel-rule-data-flow.drawio.svg)

- **入口** — `POST /v1/me/transfers` が送金依頼を受け付ける。受取 VASP は `/vasp/v1/travel-rule/transfers` で電文を受け取る。 [VASP の HTTP ルート](../services/vasp/src/http.ts)
- **処理** — `transferService` は宛先の資格を確認する。異なる VASP の顧客間で承認が必要な場合は、`travelRuleService` が受取 VASP の署名付き承認を待つ。承認後に `transferWithTravelRule` の代理送信を依頼する。L2 では `TravelRuleCompliance.consume` が承認を検証して参照 ID を記録する。 [送金サービス](../services/vasp/src/transfers.ts) · [電文と承認](../services/vasp/src/travel-rules.ts) · [送金取引の組み立て](../services/vasp/src/transfer-chain.ts) · [`TravelRuleCompliance`](../contracts/src/TravelRuleCompliance.sol)
- **記録** — 送金元 VASP は取引ハッシュ、受付通番、取り込み位置、状態を送金の行に記録する。受取 VASP は L2 の `Transfer` を取り込んで入金を記録する。管理画面の `GET /v1/admin/transfers` はこの DB から送金・入金をページ単位で返す。電文の本文は当事者の VASP に保存する。 [管理画面への応答](../services/vasp/src/transfers.ts) · [送金・入金の保存と検索](../services/vasp/src/db/transfers.ts) · [電文の保存](../services/vasp/src/db/travel-rules.ts)
- **テスト** — 受取側の承認、参照 ID、着金を照合する。管理画面用の履歴は結合テストで検証する。 [場面 3](../e2e/scenes/scene1-5.test.ts) · [送金の結合テスト](../services/vasp/test/transfers.integration.test.ts)

## tJPY と tUSD の交換

![AtomicSwap が tJPY と tUSD の移転を同じ取引で実行する](figures/atomic-swap.drawio.svg)

- **入口** — `POST /v1/me/swaps/quote` で見積もりを取得し、`POST /v1/me/swaps` で交換を依頼する。 [VASP の HTTP ルート](../services/vasp/src/http.ts)
- **処理と記録** — `quoteService` が VASP B の自己勘定の署名付き見積もりを扱う。`swapChain.plan` が顧客の `approve` と `AtomicSwap.fill` を組み立て、Gateway が代理送信する。`fill` は署名と期限を検証し、両通貨を同じ取引で移転する。成功すると `Filled` が出て、VASP は実行結果を交換履歴に反映する。 [見積もりサービス](../services/vasp/src/quotes.ts) · [交換サービス](../services/vasp/src/swaps.ts) · [取引の組み立てと確認](../services/vasp/src/swap-chain.ts) · [`AtomicSwap`](../contracts/src/AtomicSwap.sol)
- **テスト** — 交換が 1 件の取引で成立し、見積もりが期限切れなら残高が変わらないことを確認する。 [コントラクトのテスト](../contracts/test/AtomicSwap.t.sol) · [場面 2](../e2e/scenes/scene1-5.test.ts)

## Gateway の受付から L2 取り込みまで

![代理送信と署名済み取引が Gateway の受付に集まり、L2 で実行・確定する経路](figures/transaction-flow.drawio.svg)

- **入口** — 署名済みの L2 取引は `POST /rpc` の `eth_sendRawTransaction`、VASP からの代理送信は `POST /relay/v1/forward` に入る。 [署名済み取引のルート](../services/gateway/src/routes/gateway.ts) · [代理送信のルート](../services/gateway/src/routes/relay.ts)
- **受付と記録** — `createAdmission` が取引形式、送信者の資格、nonce、残高などを検査する。受付時に通番を振り、Gateway が署名した Receipt と取引を DB に保存する。`createCommitter` は受付ログの範囲と末尾ハッシュを L2 の `ReceiptLog` に記録する。 [受付処理](../services/gateway/src/domain/admission.ts) · [Gateway の DB](../services/gateway/src/db/store.ts) · [コミット処理](../services/gateway/src/chain/commit.ts) · [`ReceiptLog`](../contracts/src/ReceiptLog.sol)
- **転送と取り込み** — `runForwarder` がキューから取り出して Sequencer に 1 件ずつ送る。`createInclusionTracker` がブロックを読み、取引ハッシュから取り込み位置を記録する。 [転送処理](../services/gateway/src/chain/forwarder.ts) · [取り込みの追跡](../services/gateway/src/chain/inclusion.ts)
- **テスト** — 同時受付で通番とハッシュ連鎖が保たれることと、L2 の並び順を検証する。 [受付の単体テスト](../services/gateway/test/admission.test.ts) · [順序の E2E](../e2e/fifo.test.ts)

## 規則違反の拒否と口座遮断

- **拒否する処理** — Gateway が送信者の資格を事前に検査する。改造版 op-reth の `KycValidator` が取引プールでも検査する。L2 のブロック実行時は op-revm の `sender_allowed` が登録簿を参照する。代理送信では `LedgerForwarder` が顧客署名者の資格を、`LedgerToken` が資産の送り手と受け手の資格を検査する。 [Gateway の受付処理](../services/gateway/src/domain/admission.ts) · [取引プールでの検査](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-reth/crates/node/src/ledgera.rs) · [実行時の判定](https://github.com/kuriyosh/optimism/blob/5eb01bea9da7a33707bf4b90ca679b51c597eee8/rust/op-revm/src/ledgera.rs) · [`LedgerForwarder`](../contracts/src/LedgerForwarder.sol) · [`LedgerToken`](../contracts/src/LedgerToken.sol)
- **遮断の入口と記録** — VASP の `POST /v1/admin/alerts/:id/request-freeze` が AML アラートから申請を作る。コンソーシアムが承認を記録し、2 名の承認が揃うと Safe 経由で `KycRegistry.blockAccount` を実行できる。申請の状態はコンソーシアムの DB に残り、承認と遮断は L2 のイベントで確かめられる。 [AML アラート](../services/vasp/src/alerts.ts) · [申請サービス](../services/consortium/src/service.ts) · [Safe の呼び出し](../services/consortium/src/safe.ts) · [`KycRegistry`](../contracts/src/KycRegistry.sol)
- **テスト** — 未登録の外部アカウントからの取引、承認のない送金、遮断後の署名を検証する。 [実行層の E2E](../e2e/scenes/scene4-enforcement.test.ts) · [場面 4・5](../e2e/scenes/scene1-5.test.ts)

## 受付順の監査と情報開示

![監査ツールが Gateway の受付証と L2 のコミット、ブロック内の取引位置を照合する](figures/audit-evidence.drawio.svg)

- **入口** — `POST /v1/fifo/run` で監査を実行する。`GET /v1/trace/:address` でアドレスを追跡し、`POST /v1/disclosures` で所属 VASP に開示を請求する。 [受付順の監査 API](../services/auditor/src/http.ts) · [追跡・開示 API](../services/auditor/src/trace.ts)
- **処理と記録** — `createAuditRunner` が受付ログ、L2 のコミット、ブロックを照合する。検査結果には違反の種類と、受付通番やブロック内の位置などの証拠を記録する。アドレスの登録・移転・残高は Indexer から取得する。氏名は所属 VASP が開示を承認した後、その VASP の API から取得する。 [監査の実行](../services/auditor/src/run.ts) · [検査項目](../services/auditor/src/checks.ts) · [監査 DB](../services/auditor/src/db/store.ts) · [Indexer の参照 API](../services/indexer/src/http.ts) · [VASP の開示処理](../services/vasp/src/disclosures.ts)
- **テスト** — 順序逆転の証拠、過去の残高、承認前後の開示結果を確かめる。 [監査の単体テスト](../services/auditor/test/checks.test.ts) · [場面 6](../e2e/scenes/scene6-audit.test.ts) · [個人情報の保存先の検査](../e2e/check-privacy.sql)

## Sequencer の切替

- **入口** — HA 構成では Gateway の起動時に `conductorCluster` を作る。過半数のノードに接続でき、稼働中で正常なリーダーが 1 台のとき、その Sequencer を転送先に選ぶ。 [HA の Compose 定義](../chain/compose/docker-compose.ha.yml) · [Gateway の起動処理](../services/gateway/src/index.ts) · [リーダーの確認](../services/gateway/src/chain/conductor.ts)
- **処理と記録** — リーダーが変わると、新しいリーダーのブロックと DB の取り込み位置を照合する。転送済みで未取り込みの取引をキューに戻し、同じ受付通番で送り直す。 [取り込み位置の同期](../services/gateway/src/chain/inclusion.ts) · [キューと受付ログ](../services/gateway/src/db/store.ts)
- **テスト** — 過半数を失うと転送先を選べないことと、切替をまたいで受け付けた取引が取り込まれることを確認する。 [リーダー選択のテスト](../services/gateway/test/conductor.test.ts) · [場面 7](../e2e/scenes/scene7-failover.test.ts)

## 実行結果と確定を見分ける

![Sequencer での取り込みから、L1 へのバッチ公開を経て確定するまで](figures/block-finality.drawio.svg)

| 状態 | コードで確認する箇所 |
| --- | --- |
| 受付前の拒否 | 受付の事前検査の記録は Gateway の `/v1/rejections` で確認する。この段階では受付通番も L2 の取引レシートもない。VASP 内で送信を止めた場合は VASP の履歴に理由が残る。 [Gateway のルート](../services/gateway/src/routes/gateway.ts) · [送金サービス](../services/vasp/src/transfers.ts) |
| 受付済み | Gateway の署名付き Receipt が発行されている。転送とブロックへの取り込みはその後に追跡する。転送先に拒否された場合も受付証は残る。 [受付処理](../services/gateway/src/domain/admission.ts) · [取り込みの追跡](../services/gateway/src/chain/inclusion.ts) |
| 取り込み済みの実行失敗 | L2 の取引レシートに失敗が残る。Indexer は実行トレースなどから失敗理由を求める。顧客の署名付き依頼は、失敗後も期限まで有効な場合がある。VASP の送金処理は、依頼の nonce が消費されたか、期限が確定ブロック上で過ぎたかも確認する。 [Indexer の失敗解析](../services/indexer/src/failures.ts) · [送金結果の追跡](../services/vasp/src/transfers.ts) |
| 取り込みと確定段階 | VASP の履歴の `confirmed` は L2 への取り込みと実行結果を確認した状態。L1 に基づく確定段階は、Indexer が `safe`・`finalized` のブロックを取り込み済みのハッシュと照合して記録する。 [送金結果の追跡](../services/vasp/src/transfers.ts) · [Indexer の同期](../services/indexer/src/sync.ts) |

![L2 が再編成されたとき、Indexer が共通のブロックまで戻って取り込み直す](figures/indexer-reorg.drawio.svg)

L2 の再編成を検出すると、Indexer の `indexerSync` は共通の祖先ブロックまで戻り、新しいブロックを取り込み直します。VASP の `transferService` も巻き戻しを行います。取り消された入金は `reorged`、送金は `submitted` に戻し、新しい履歴を読み直します。 [Indexer の同期](../services/indexer/src/sync.ts) · [VASP の取り込み追跡](../services/vasp/src/transfers.ts) · [送金 DB の巻き戻し](../services/vasp/src/db/transfers.ts) · [Indexer の再編成テスト](../services/indexer/test/sync.test.ts)
