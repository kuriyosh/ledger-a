# Gateway によるガス代の負担と送信順の検証

**Gateway が VASP の代理送信にかかるガス代を全額負担する。** VASP は顧客や管理者の鍵で操作内容に署名し、代理送信の依頼には自社の鍵で署名する。顧客の鍵とガス代を支払う鍵は別である。

## 誰がどの順序を決めるか

| 記録 | 管理者 | 検証する内容 |
| --- | --- | --- |
| 署名者の取引連鎖ハッシュ | LedgerForwarder | 署名した直前の操作が成立しているか。異なる署名者の間には順序を設けない。 |
| 外側の EVM nonce | Gateway | 同じ支払い口座からの取引を重複して実行していないか。 |
| 受付通番と受付証 | Sequencer | 受け付けた取引を通番順に処理したか。 |

## 送信から確定まで

![共通 Gateway と Sequencer の間の送信経路](figures/architecture-writes.drawio.svg)

1. [VASP](../services/vasp/src/intents.ts) は署名済みの依頼を自社 DB に保存し、Gateway に送る。
2. [Gateway](../services/gateway/src/index.ts) は受領に署名し、Sequencer の仮状態で事前実行する。拒否する場合は理由に署名して記録する。
3. Gateway は外側の取引に署名して提出し、Sequencer が Raft に記録した受付証を取得する。
4. VASP は受付証と署名済み依頼を照合する。送金が受付済みなら、同じ顧客の次の送金を確定前に受け付けられる。失敗した場合の再開条件は[連続送金とキャンセル](architecture.md#連続送金とキャンセル)を参照。

ハッシュの計算方法、署名対象、監査用 API は[署名付き依頼と実行結果の照合](vasp-intent.md)にまとめている。

## ガス代を払わずに管理権限を行使する方法

すべての VASP 発取引を [LedgerForwarder](../contracts/src/LedgerForwarder.sol) 経由に統一する。送信元は内側の [ForwardRequest](../packages/shared/src/forward-request.ts) に署名する。外側の `from` と受付証の `sender` はインフラ口座であり、顧客や管理者の識別には使わない。

| 操作 | 内側の署名者 | 許可する呼び出し |
| --- | --- | --- |
| [顧客送金](../services/vasp/src/transfer-chain.ts) | 顧客鍵を預かる VASP | tJPY・tUSD の `transfer`。他社の顧客宛てでは VASP が受取側の承認を検証してから署名する。 |
| [交換条件の登録](../services/vasp/src/quotes.ts) | 両替事業者の自己勘定 | 各通貨の在庫承認枠と `ExchangeRegistry.setTerms` を一括で署名する。 |
| [両替・異通貨送金](../services/vasp/src/swap-chain.ts) | 顧客 | 支払通貨にかかわらず、専用口座から執行する `exchange` または `exchangeTransfer` の指図に署名する。 |
| 自己勘定からの振替 | 自己勘定の鍵を預かる VASP | 自社の有効な顧客への `transfer` |
| 顧客・自己勘定の管理 | 所属 VASP の管理者 | `registerCustomer`、`registerAccount`、`suspendAccount`、`reinstateAccount`、`revokeAccount`、`renewAccount` |
| 失敗した送金の署名の無効化 | 元の顧客の鍵を預かる VASP | 資産を移転しないキャンセル。停止中も署名できる。 |
| VASP の接続先変更 | 当該 VASP の管理者 | `setVaspEndpoint` |

[KycRegistry](../contracts/src/KycRegistry.sol) は信頼する Forwarder を実装コントラクトの配備時に 1 件だけ固定し、ERC-2771 の `isTrustedForwarder` に対応する。VASP 管理操作では信頼済み Forwarder 経由に限って元の署名者を復元し、`_adminVaspId`、管理対象の所属確認、`AccountUpdated` の操作主体に使う。署名者が現在の管理者であり、口座と所属 VASP が有効であり、[Blocklist](../contracts/src/Blocklist.sol) で遮断されていないことを実行時にも確認する。

`onlyConsortium` は引き続き直接の `msg.sender` を検査する。Gateway や Forwarder に管理権限を付与せず、コンソーシアム専用操作は代理送信の対象にしない。登録簿の既存ストレージ位置は[実行層の資格検査](../chain/execution/src/main.rs)が直接参照するため変更しない。

[デモの自己勘定登録・振替](../services/demo-tools/src/treasury.ts)も各 VASP の API に依頼し、管理者や自己勘定の取引連鎖ハッシュを使う。`demo-tools` に VASP の管理者鍵や自己勘定鍵を渡さない。発行体の発行、コンソーシアムの決議実行、Ethereum への公開は各運営主体の取引であり、VASP の口座を使わない。

## 鍵と接続先

Gateway は全 VASP に共通の支払い口座と署名鍵を 1 組だけ持つ。[初期設定](../chain/scripts/raft-bootstrap.ts)でインフラ運営者がこの口座を Genesis の `relayers` に入れて初期残高を与え、登録簿ではネットワーク所属（`vaspId = 0`）の `RELAYER` として登録する。VASP の管理者、自己勘定、顧客、代理送信依頼の署名者は送信許可リストに含めず、初期残高も不要とする。

[Compose](../docker-compose.raft.yml) では `services/gateway` だけに代理送信鍵を渡す。VASP は `GATEWAY_URL` に署名済みの依頼と取り消しを送り、`SEQUENCER_URL` は照会と結果確認にだけ使う。Auditor は Gateway を経由せず各 VASP の監査 API に接続する。内部 API は会社ごとに認証し、Web には公開しない。顧客の氏名・住所、トラベルルールの原文、秘密鍵はどちらの API にも送らない。

VASP の代理送信依頼の署名鍵は顧客鍵、管理者鍵、トラベルルール署名鍵とは別にする。受付署名鍵 `receipt.key` は Sequencer だけが持つ。[受付証のドメイン名](../packages/shared/src/receipt.ts) `ledgerA Gateway` は固定値で、Gateway に受付証の発行権限はない。

## 事前実行と利用者への通知

事前実行は Gateway が担当する。VASP は本人確認と必要な業務承認を終えてから署名済み依頼を送る。Gateway はブロックタグに `pending` を指定し、共通口座から、提出予定と同じ宛先・calldata・値・ガス上限で `eth_call` を行う。一括署名した操作は分けずに `executeAll` のまま試す。事前実行で台帳の状態や nonce は変わらない。

OP Stack では、`pending` で Revert した場合に同じ呼び出しを確定ブロックのハッシュを指定して再実行する。Revert データが一致した場合に限って拒否に署名する。確定状態では成功する場合や理由が異なる場合は保留し、同じ依頼を再試行する。

| 判定 | 利用者への応答 |
| --- | --- |
| 事前実行で Revert し、拒否が Raft に記録された | ブロック生成を待たず、VASP は元の HTTP リクエストに `422` と `requestId`、`status: rejected`、`errorCode` を返す。 |
| 承認待ち、同じ署名者の先行依頼の照合待ち、または取引受付済み | VASP は `202` と `requestId` を返す。以降の拒否・確定結果は Server-Sent Events（SSE）で通知する。 |
| RPC 障害、応答の消失、拒否記録の成否不明 | 取引失敗とは断定しない。保存済みの依頼は処理中とし、同じ `requestId` で照合を続ける。 |

Gateway は既知のコントラクトエラーを利用者向けのコードに変換する。たとえば `InsufficientUnfrozenBalance` は `INSUFFICIENT_AVAILABLE_BALANCE`、`AccountFrozen` は `ACCOUNT_FROZEN` とする。原因を特定できない Revert は `EXECUTION_REVERTED` とし、生のエラーデータや内部の RPC メッセージを画面に出さない。

事前実行に成功しても、先行取引で状態が変われば本番実行は失敗し得る。VASP は受付直後から `ledgera_waitForFinality` で結果を待ち、照合した結果を DB に保存してから通知する。待ち時間切れなら照会を続ける。確定した Revert は `reverted`、実行前の除外は `excluded` として区別し、失敗通知を署名期限まで遅らせない。実行レシートから原因が分からない場合は推測しない。

クライアントは `GET /v1/me/requests/:requestId` で最新状態を取得する。`Accept: text/event-stream` を指定すると、接続時の状態とその後の変更を SSE で受信できる。再接続には同じ `requestId` を使う。VASP は照会と購読のどちらでも依頼者を認証し、他の利用者の結果を返さない。

## Gateway の費用管理と送信処理

Gateway は顧客鍵の署名から専用口座のアドレスを再計算し、送信元口座の所属と依頼元を照合する。配備済みの宛先と上表の呼び出しだけを許可する。内外の `value` は 0 とし、引数を復号して再エンコードした結果が元のバイト列と一致することを確認する。単独の `approve`、任意の一括実行、生取引の持ち込みは認めない。

Gateway は会社ごとに日次の件数上限 `DAILY_COUNT` とガス代上限 `DAILY_WEI` を設ける。外側のガス上限と単価を決め、未精算分を含めて `gasLimit × maxFeePerGas` に、OP Stack では GasPriceOracle の L1 手数料見積もりを加えて予約する。再署名するときは、同じ依頼の古い予約を除いた合計に新しい見積もりを加え、上限内であれば予約額を更新する。支払い口座から `eth_call` で事前実行し、送信しない場合は予約を解放する。予算超過や資金不足を理由に VASP へ請求したり、VASP 鍵で直接送信したりしない。

Gateway は依頼ごとに署名と権限を検査する。共通口座からの事前実行、外側の署名、受付確認は直列に行う。`eth_getTransactionCount(address, "pending")` で外側の nonce を取得し、`vaspId`、`requestId`、`intentHash`、口座、nonce、予約額、署名済み生取引、`txHash` を専用の PostgreSQL に保存してから提出する。受付証を取得すればブロック確定を待たずに次の依頼へ進める。

| 結果 | 費用と回復処理 |
| --- | --- |
| 送信中の通信断・再起動 | 依頼の状態と `ledgera_getReceipt(txHash)` を照会する。未受付で有効なら同一の生取引だけを再送する。共通口座の nonce が使用済みか分からない間は予約を保ち、全社の新規署名を止める。 |
| 事前実行で Revert | 署名付きの拒否を記録して予約を解放する。外側の取引を作らず、ガス代も全体の受付通番も発生しない。 |
| 提出時の署名不正や順序違反 | 提出を拒否する。依頼は未解決のため、正しい再提出か期限切れを待つ。 |
| 受付後の除外 | `ledgera_waitForFinality` の `excluded` と受付証を保存する。予約を解放し、後続の未処理分と外側の nonce を照合する。除外自体はガスも nonce も消費しない。 |
| 成功・Revert | `gasUsed × effectiveGasPrice` と実際の L1 手数料をインフラの費用として一度だけ計上し、予約との差額を戻す。どちらも外側の nonce を消費する。 |

たとえば 41 番で VASP A を停止し、42 番で A の顧客の送金を実行する。インフラ口座は A に所属しないため外側の資格検査は通るが、Forwarder が顧客と所属 VASP の資格を再確認して Revert する。41 番で支払い口座自体を遮断した場合は、42 番を実行直前に除外する。どちらも 42 番の受付記録は残る。

## 検証条件

新しい Genesis を持つ独立した開発ネットワークで、VASP のネイティブ通貨残高を 0 にして試験する。[登録処理](../services/vasp/src/chain.ts)も[顧客の代理送信処理](../services/vasp/src/sequencer-relay.ts)も、VASP 内では外側の取引を作らない。

| 試験 | 確認する結果 |
| --- | --- |
| 顧客・自己勘定の登録、振替、送金、交換、停止・再開 | VASP と顧客のネイティブ通貨残高は 0 のまま。インフラ口座の減少額が成功・Revert の実行レシートの合計と一致する。 |
| 他社の管理者、偽の Forwarder、管理者交代、コンソーシアム操作 | 権限のない操作は成立しない。正当な管理操作ではイベントに元の管理者が残る。 |
| 同時再送、Gateway 停止、リーダー交代 | 1 件の依頼に対し受付と費用計上はそれぞれ高々 1 件。同じ会社の別の署名者は、先の依頼の確定を待たない。共通口座の送信結果が不明なら、照合が済むまで B も待つ。 |
| エラー通知 | 残高不足、凍結、承認不備、未知の Revert で、依頼から画面表示までの時間を測る。同期拒否、承認待ち後の拒否、本番実行の失敗を分け、SSE 切断後も同じ結果を取得できることを確認する。 |
| 負荷試験 | VASP の依頼の保存開始から確定確認までを測り、100 TPS・P99 2 秒以内を検証する。[RPC 直送の測定値](architecture.md#100-tps-の性能試験)で代用しない。 |
