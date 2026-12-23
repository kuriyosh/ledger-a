# Gateway によるガス代の負担と送信順の検証

**VASP は口座管理を含め、どの取引でもガス代を払わない。** VASP は送信元の鍵で取引内容を承認し、自社の鍵で送信順に署名する。インフラ運営者の Gateway が外側の EIP-1559 取引に署名し、インフラ口座からガス代を払う。顧客の送金額からも手数料を差し引かない。

各 VASP は送信したい順に依頼をハッシュでつなぎ、**Gateway に送る前に署名付きの送信意図を自社の DB に保存する**。ネットワークへの書き込みは Gateway に一本化する。監査人は[各社の読み取り専用 API](vasp-intent.md#監査人向けの読み取り専用-api)から送信意図を取得し、Sequencer の受領記録や受付証と照合する。

[開発ネットワーク](architecture.md#取引の送信)では、[Gateway](../services/gateway/src/index.ts) と [VASP の送信意図ログ](../services/vasp/src/intents.ts)をそれぞれ別の PostgreSQL スキーマで管理する。日次の会社別件数と予約込みの費用上限は `DAILY_COUNT` と `DAILY_WEI` で指定する。開発ネットワークではガス単価と上限単価を 1 wei に固定する。

## 誰がどの順序を決めるか

| 記録 | 決める主体 | 検証すること |
| --- | --- | --- |
| VASP ごとの送信意図 `vaspSeq` | 各 VASP | 同じ会社の依頼が、顧客や業務の種類をまたいでどの順に並ぶか |
| Gateway の受領と転送 | Gateway が署名し、Sequencer が記録 | どの依頼を受け取り、どの取引として提出したか。後続を先に提出していないか |
| 全体の受付通番 `seq` | Sequencer | 全社の取引をどの順に受け付け、ブロックに取り込んだか |

たとえば A が「7 番：顧客の送金 → 8 番：管理者による口座停止」、B が「3 番：通貨交換」を登録する。全体の受付順が `41:A7 → 42:B3 → 43:A8` なら正常である。B3 が A7 より先でも構わない。A7 が未処理なのに Gateway が A8 を先に提出したら、Sequencer は逆転の試みを記録して A8 を拒否する。A8 に全体の通番は付かない。

## 送信から確定まで

```mermaid
sequenceDiagram
    actor U as 利用者
    participant A as VASP A
    participant G as Gateway（インフラ）
    participant S as Sequencer（Raft）
    participant V as Auditor
    U->>A: 操作を依頼（requestId）
    A->>A: 送信元が取引に署名し、VASP が A7 のハッシュに署名
    A->>A: A7 を自社 DB の送信意図ログに追記
    A->>G: 署名付きの A7 と取引内容
    G->>S: A7 と Gateway の受領署名をまとめて登録
    S-->>G: Raft への記録完了
    G->>G: 内容・予算・順序を検査
    G->>S: 共通口座から Forwarder を eth_call
    alt 事前実行で Revert
        G->>S: A7 の署名付き拒否理由を提出
        S-->>G: Raft に拒否を記録、A8 の提出を許可
        G-->>A: HTTP 422 とエラーコード
        A-->>U: HTTP 422 と失敗理由
    else 事前実行に成功
        G->>G: 共通口座で外側の取引に署名
        G->>S: A7 と生取引を結び付けて提出
        S->>S: 順序・内容を検証し、A7 と受付 41 番を一緒に記録
        S-->>G: 署名付き受付証（41 番）
        G-->>A: 同じ受付証と取引ハッシュ
        A-->>U: HTTP 202 処理中
        S->>S: 全体の受付順に実行し、Raft で確定
        A->>S: 確定した実行結果とイベントを照合
        A-->>U: SSE で成功・失敗を通知
    end
    V->>A: 監査 API で署名付きの送信意図を取得
    V->>S: 受領、拒否または受付、確定結果を取得
    V->>V: VASP ごとの通番とハッシュを照合
```

VASP の DB に A7 があっても、Gateway が受け取ったとは限らない。Gateway の受領署名は、Sequencer が実行対象として取引を受け付けた証明ではない。受付証も送金成功を意味しない。たとえば 1,000 tJPY の送金なら、VASP は確定した実行結果と、指定した宛先に 1,000 tJPY が移った `Transfer` イベントの両方を確認する。

ハッシュの計算方法、署名対象、登録・提出 API、欠番と取り消しの扱いは[送信順の検証仕様](vasp-intent.md)に定める。

## ガス代を払わずに管理権限を行使する方法

すべての VASP 発取引を [LedgerForwarder](../contracts/src/LedgerForwarder.sol) 経由に統一する。送信元は内側の [ForwardRequest](../packages/shared/src/forward-request.ts) に署名する。外側の `from` と受付証の `sender` はインフラ口座であり、顧客や管理者の識別には使わない。

| 操作 | 内側の署名者 | 許可する呼び出し |
| --- | --- | --- |
| [顧客送金](../services/vasp/src/transfer-chain.ts) | 顧客鍵を預かる VASP | tJPY・tUSD の `transfer` または `transferWithTravelRule`。必要な場合は受取側の承認を含める。 |
| [通貨交換](../services/vasp/src/swap-chain.ts) | 顧客と所属 VASP の自己勘定。見積もりには自己勘定が署名 | 顧客の `approve` → 自己勘定の `approve` → 顧客の `AtomicSwap.fill` を `executeAll` で 1 取引にする。承認先・通貨・数量・交換者・期限を見積もりと照合する。 |
| 自己勘定からの振替 | 自己勘定の鍵を預かる VASP | 自社の有効な顧客への `transfer` |
| 顧客・自己勘定の管理 | 所属 VASP の管理者 | `registerAccount`、`suspendAccount`、`reinstateAccount`、`revokeAccount`、`renewAccount` |
| VASP の接続先変更 | 当該 VASP の管理者 | `setVaspEndpoint` |

[KycRegistry](../contracts/src/KycRegistry.sol) は信頼する Forwarder を実装コントラクトの配備時に 1 件だけ固定し、ERC-2771 の `isTrustedForwarder` に対応する。VASP 管理操作では信頼済み Forwarder 経由に限って元の署名者を復元し、`_adminVaspId`、管理対象の所属確認、`AccountUpdated` の操作主体に使う。署名者が現在の管理者であり、口座と所属 VASP が有効であることを実行時にも確認する。

`onlyConsortium` は引き続き直接の `msg.sender` を検査する。Gateway や Forwarder に管理権限を付与せず、コンソーシアム専用操作は代理送信の対象にしない。登録簿の既存ストレージ位置は[実行層の資格検査](../chain/execution/src/main.rs)が直接参照するため変更しない。

[デモの自己勘定登録・振替](../services/demo-tools/src/treasury.ts)も各 VASP の API に依頼し、同じ社内通番を使う。`demo-tools` に VASP の管理者鍵や自己勘定鍵を渡さない。発行体の発行、コンソーシアムの決議実行、Ethereum への公開は各運営主体の取引であり、VASP の口座を使わない。

## 鍵と接続先

Gateway は全 VASP に共通の支払い口座と署名鍵を 1 組だけ持つ。[初期設定](../chain/scripts/raft-bootstrap.ts)でインフラ運営者がこの口座を Genesis の `relayers` に入れて初期残高を与え、登録簿ではネットワーク所属（`vaspId = 0`）の `RELAYER` として登録する。VASP の管理者、自己勘定、顧客、送信順の署名者は送信許可リストに含めず、初期残高も不要とする。

[Compose](../docker-compose.raft.yml) では `services/gateway` だけに代理送信鍵を渡す。VASP は `GATEWAY_URL` に署名済みの依頼と取り消しを送り、`SEQUENCER_URL` は照会と結果確認にだけ使う。Auditor は Gateway を経由せず各 VASP の監査 API に接続する。内部 API は会社ごとに認証し、Web には公開しない。顧客の氏名・住所、トラベルルールの原文、秘密鍵はどちらの API にも送らない。

VASP の順序署名鍵は顧客鍵、管理者鍵、トラベルルール署名鍵とは別にする。受付署名鍵 `receipt.key` は Sequencer だけが持つ。[受付証のドメイン名](../packages/shared/src/receipt.ts) `ledgerA Gateway` は固定値で、Gateway に受付証の発行権限はない。

## 事前実行と利用者への通知

事前実行は Gateway が担当する。VASP は本人確認と必要な業務承認を終えてから署名済み依頼を送る。Gateway は確定ブロックのハッシュを指定し、共通口座から、提出予定と同じ宛先・calldata・値・ガス上限で `eth_call` を行う。交換は 3 操作を分けず `executeAll` のまま試す。事前実行で台帳の状態や nonce は変わらない。

| 判定 | 利用者への応答 |
| --- | --- |
| 事前実行で Revert し、拒否が Raft に記録された | ブロック生成を待たず、VASP は元の HTTP リクエストに `422` と `requestId`、`status: rejected`、`errorCode` を返す。 |
| 承認待ち、同社の先行依頼待ち、または取引受付済み | VASP は `202` と `requestId` を返す。以降の拒否・確定結果は Server-Sent Events（SSE）で通知する。 |
| RPC 障害、応答の消失、拒否記録の成否不明 | 取引失敗とは断定しない。保存済みの依頼は処理中とし、同じ `requestId` で照合を続ける。 |

Gateway は既知のコントラクトエラーを利用者向けのコードに変換する。たとえば `InsufficientUnfrozenBalance` は `INSUFFICIENT_AVAILABLE_BALANCE`、`AccountFrozen` は `ACCOUNT_FROZEN` とする。原因を特定できない Revert は `EXECUTION_REVERTED` とし、生のエラーデータや内部の RPC メッセージを画面に出さない。

事前実行に成功しても、先行取引で状態が変われば本番実行は失敗し得る。VASP は受付直後から `ledgera_waitForFinality` で結果を待ち、照合した結果を DB に保存してから通知する。待ち時間切れなら照会を続ける。確定した Revert は `reverted`、実行前の除外は `excluded` として区別し、失敗通知を署名期限まで遅らせない。実行レシートから原因が分からない場合は推測しない。

クライアントは `GET /v1/me/requests/:requestId` で最新状態を取得する。`Accept: text/event-stream` を指定すると、接続時の状態とその後の変更を SSE で受信できる。再接続には同じ `requestId` を使う。VASP は照会と購読のどちらでも依頼者を認証し、他の利用者の結果を返さない。

## Gateway の費用管理と送信処理

Gateway は依頼元と実際の署名者の所属を照合し、配備済みの宛先と上表の呼び出しだけを許可する。内外の `value` は 0 とし、引数を復号して再エンコードした結果が元のバイト列と一致することを確認する。単独の `approve`、任意の一括実行、生取引の持ち込みは認めない。

Gateway は会社ごとに件数とガス代の上限を設ける。外側のガス上限と単価を決め、未精算分を含めて `gasLimit × maxFeePerGas` をインフラ予算から予約する。支払い口座から `eth_call` で事前実行し、送信しない場合は予約を解放する。予算超過や資金不足を理由に VASP へ請求したり、VASP 鍵で直接送信したりしない。

Gateway は各 VASP の先頭にある依頼を並行して検査する。検査に通った依頼だけを対象に、共通口座の nonce 取得から受付確認までを直列化する。`eth_getTransactionCount(address, "pending")` で外側の nonce を取得し、`vaspId`、`requestId`、`intentHash`、口座、nonce、予約額、署名済み生取引、`txHash` を専用の PostgreSQL に保存してから提出する。受付証を取得すればブロック確定を待たずに次の依頼へ進める。

| 結果 | 費用と回復処理 |
| --- | --- |
| 送信中の通信断・再起動 | 意図の状態と `ledgera_getReceipt(txHash)` を照会する。未受付で有効なら同一の生取引だけを再送する。共通口座の nonce が使用済みか分からない間は予約を保ち、全社の新規署名を止める。 |
| 事前実行で Revert | 署名付きの拒否を記録して予約を解放する。外側の取引を作らず、ガス代も全体の受付通番も発生しない。 |
| 提出時の署名不正や順序違反 | 提出を拒否する。送信意図自体は未解決のため、正しい再提出、取り消し、期限切れのいずれかを待つ。 |
| 受付後の除外 | `ledgera_waitForFinality` の `excluded` と受付証を保存する。予約を解放し、後続の未処理分と外側の nonce を照合する。除外自体はガスも nonce も消費しない。 |
| 成功・Revert | `gasUsed × effectiveGasPrice` をインフラの費用として一度だけ計上し、予約との差額を戻す。どちらも外側の nonce を消費する。 |

たとえば 41 番で VASP A を停止し、42 番で A の顧客の送金を実行する。インフラ口座は A に所属しないため外側の資格検査は通るが、Forwarder が顧客と所属 VASP の資格を再確認して Revert する。41 番で支払い口座自体を遮断した場合は、42 番を実行直前に除外する。どちらも 42 番の受付記録は残る。

## 検証条件

新しい Genesis を持つ独立した開発ネットワークで、VASP のネイティブ通貨残高を 0 にして試験する。[登録処理](../services/vasp/src/chain.ts)も[顧客の代理送信処理](../services/vasp/src/sequencer-relay.ts)も、VASP 内では外側の取引を作らない。

| 試験 | 確認する結果 |
| --- | --- |
| 顧客・自己勘定の登録、振替、送金、交換、停止・再開 | VASP と顧客のネイティブ通貨残高は 0 のまま。インフラ口座の減少額が成功・Revert の実行レシートの合計と一致する。 |
| 他社の管理者、偽の Forwarder、管理者交代、コンソーシアム操作 | 権限のない操作は成立しない。正当な管理操作ではイベントに元の管理者が残る。 |
| 同時再送、Gateway 停止、リーダー交代 | 1 件の送信意図に対し受付と費用計上はそれぞれ高々 1 件。A の事前検査中も B は送信できる。共通口座の送信結果が不明なら、照合が済むまで B も待つ。 |
| エラー通知 | 残高不足、凍結、承認不備、未知の Revert で、依頼から画面表示までの時間を測る。同期拒否、承認待ち後の拒否、本番実行の失敗を分け、SSE 切断後も同じ結果を取得できることを確認する。 |
| 負荷試験 | VASP の送信意図の保存開始から確定確認までを測り、100 TPS・P99 2 秒以内を検証する。[RPC 直送の測定値](architecture.md#100-tps-の性能試験)で代用しない。 |
