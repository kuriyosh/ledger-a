# 08 デモ画面とデモ用ツール

## 1. 画面の構成

1 つの Next.js アプリ（`apps/web`）に全役割の画面を入れる。

- 左は利用者や各担当者のアプリ画面。利用者のウォレットには VASP 名を表示する。
- 右は「デモ・検証用」パネル。役割の切り替え、デモ操作、送金・交換の検証操作、チェーン表示をまとめる。利用者向けの画面とは枠と背景色を分ける。
- 「確認を飛ばして送る」は、左の送金フォームの内容を使う。「期限切れの見積もりで実行」も右側に表示する。
- 役割を切り替えても、右側のチェーン表示は残る。取引ビューアーでも右側から役割を切り替えられる。
- 狭い画面では、アプリ画面の下にデモ・検証用パネルを表示する。画面上部のリンクからパネルへ移動できる。
- 取引一覧は 2 秒ごとに取得する。取引はブロックへの取り込みと Indexer の同期後に表示される。
- 文言は日本語。

| パス | 画面 |
|---|---|
| `/` | `/user/a` に移動 |
| `/user/a`、`/user/b` | ユーザー（VASP のウォレットアプリ） |
| `/vasp/a`、`/vasp/b` | VASP 管理 |
| `/issuer` | 発行体（信託）。デモ時のみ |
| `/consortium` | コンソーシアム |
| `/auditor` | 監査者 |
| `/attacker` | 外部ユーザー |
| `/explorer` | L2 の取引ビューアー |

## 2. データの取得

![ブラウザは Next.js の Route Handler を経由する。サーバー側で必要なトークンを付けて中継する。](figures/web-api-routing.drawio.svg)

- ブラウザは Next.js の Route Handler（`/api/<サービス名>/...`）を経由する。中継はループバックと `WEB_ALLOWED_ORIGIN` で指定した接続先を受け付ける。LAN 経由の更新では同じ `Origin` が必要。設定方法は [開発と運用](10-dev-ops.md#71-web-画面の-lan-公開) を参照する。
- Route Handler が管理者用の API にサービスごとのトークンを付ける。開示請求には監査者用のトークンを付ける。トークンは Web サーバー内で使う。
- ユーザーのセッショントークンは VASP ごとに `sessionStorage` に持つ。
- 取得は TanStack Query。一覧は 2 秒、進行中の操作は 1 秒ごとに再取得する。

| Route Handler | 転送先 |
|---|---|
| `/api/vasp-a/*`、`/api/vasp-b/*` | vasp-a、vasp-b |
| `/api/consortium/*` | consortium |
| `/api/indexer/*` | indexer |
| `/api/auditor/*` | auditor |
| `/api/gateway/*` | gateway（公開 API だけ） |
| `/api/demo/*` | demo-tools |

## 3. ユーザー画面

対象は VASP の顧客。`/user/a` は VASP A、`/user/b` は VASP B の API を呼ぶ。

| 状態 | 表示 |
|---|---|
| 未ログイン | 口座開設フォーム（氏名、生年月日、国、住所、メール）。既存顧客はメールでログイン |
| 審査待ち | 「審査中」。2 秒ごとに状態を確認する |
| 承認済み | ホーム |

ホームの要素。

| 要素 | 内容 | API |
|---|---|---|
| 残高 | tJPY、tUSD | `GET /v1/me/balances` |
| アドレス | 短縮表示とコピー | `GET /v1/me` |
| 送金 | 宛先アドレス、受取人の氏名、トークン、金額。手数料は「0 円」と表示する | `POST /v1/me/transfers` |
| 送金の進行 | 相手 VASP の確認中 → 承認済み → 送信済み（通番）→ 完了。失敗時は理由 | `GET /v1/me/transfers/:id` |
| 交換 | 売るトークン、買うトークン、金額 → 見積もり（レート、残り秒数）→ 実行 | `POST /v1/me/swaps/quote`、`POST /v1/me/swaps` |
| 履歴 | 送金、入金、交換 | `GET /v1/me/transfers` |

デモ用の操作（`DEMO_MODE` のときだけ表示）。

| 操作 | 効果 |
|---|---|
| 「確認を飛ばして送る」 | `demo.skipChecks` を付けて送金する |
| 「期限切れの見積もりで実行」 | 見積もりの期限後に、`demo.allowExpired` を付けて交換する |

「確認を飛ばして送る」の横の i マークにポインターを重ねると、宛先の登録確認とトラベルルールの情報交換・承認を省く操作だと説明する。チェーン側の検証が残ることも示す。キーボードのフォーカスとタップでも説明を表示する。

`DEMO_MODE` のときは、口座開設とログインのメールアドレス欄に、現在のデモ回の値を初期表示する（例: `sato.r3@example.com`）。回ごとに別の顧客になる（[09-flows.md](09-flows.md) の 9 節）。

失敗理由の表示。

| `errorCode` | 文言 |
|---|---|
| `SignerNotAllowed` | あなたのアドレスは現在取引できません |
| `AccountNotEligible` | 相手、またはあなたのアドレスは取引できません |
| `TravelRuleRequired` | 相手の事業者の確認が必要な送金です |
| `QuoteExpired` | 見積もりの有効期限が切れました |
| `AccountFrozen`、`EnforcedPause` | このトークンは現在動かせません |
| その他 | エラー名をそのまま表示する |

## 4. VASP 管理画面

| タブ | 内容 | 操作 |
|---|---|---|
| 顧客 | ID、氏名、KYC の状態、アドレス、Registry の状態と有効期限 | 承認、却下、停止、停止の解除、入金（デモ） |
| 送金履歴 | 自社の DB に記録された送金・入金。記録日時、顧客 ID、双方のアドレス、金額、状態、失敗理由 | ページ送り、取引ハッシュをビューアーで開く |
| トラベルルール（受信） | 状態、送金額、双方の所属 VASP・氏名・アドレス、氏名の照合結果 | 承認、却下 |
| トラベルルール（送信） | 状態、送金額、双方の所属 VASP・氏名・アドレス | - |
| アラート | 規則、対象の顧客、金額、状態、根拠の入金の確定段階、申請の進行（承認 n / 2） | 凍結を申請、閉じる |
| 開示請求 | アドレス、請求者、理由、状態 | 承認、却下 |

- 「送金履歴」は `GET /v1/admin/transfers` から取得する。`confirmed` は「L2 取り込み済み」と表示する。

- 受信・送信とも「残高・取引の詳細」を開くと、双方の tJPY・tUSD 残高と取得時点のブロックを表示する。参照 ID、記録日時、有効期限、取引ハッシュも確認できる。

- 氏名などの個人情報が見えるのはこの画面とユーザー画面だけ。
- 根拠の入金が再編成で消えたアラートは「無効」と表示する。遮断済みのアラートには「根拠の入金が消えた」と表示する（05 章 4.6）。
- Registry の状態と有効期限は indexer から取る。VASP の DB の値と並べて表示する。
- 「tJPY の発行と自己勘定」では、発行体のアドレスと自社の自己勘定の残高を表示する。「自己勘定に発行する」で、発行体が自社の自己勘定に tJPY を発行する。
- 顧客の「入金（デモ）」で tJPY を選ぶと、自社の自己勘定から顧客に振り替える。残高が足りない場合は先に発行する。tUSD を選んだ場合は、発行体が顧客に発行する。発行と入金の操作は `DEMO_MODE` のときだけ表示する。

### 4.1 発行体（信託）画面

- tJPY の総供給量、発行体とトークンのアドレス、VASP A・B の自己勘定残高を表示する。総供給量と残高は同じ L2 ブロックの値。
- デモで自己勘定に発行した直近 20 件の発行先、金額、状態、取引ハッシュを表示する。取り込み済みの取引は取引ビューアーで開ける。
- 表示には `GET /v1/issuer/overview` を使う。発行と顧客への振替は VASP 画面で行う。

## 5. コンソーシアム画面

| 要素 | 内容 |
|---|---|
| 構成員の切替 | 構成員 1、2、3 のどれとして操作するかを選ぶ |
| 申請の一覧 | 種別、対象、理由、申請者、状態、承認数 |
| 申請の詳細 | 呼び出し先、関数、引数、`safeTxHash`、承認者ごとの取引ハッシュとブロック |
| 操作 | 承認、実行、取り下げ |
| Registry の概要 | VASP の一覧（ID、名前、状態）、規則の有効フラグ、バージョン |

- 承認すると、右のチェーン表示に `approveHash` の取引が出る。
- 実行すると、`execTransaction` の取引と `AccountUpdated` のイベントが出る。
- 承認のある申請の取り下げは、2 人の構成員が順に「取り下げ」を押す。チェーン表示に、取消取引の `approveHash` と `execTransaction` が出る（06 章 4.4）。1 人目が押した後は「取り下げ中（1 / 2）」と表示する。
- VASP から取り下げの依頼がある申請には、依頼の理由を表示し、「実行」を無効にする。
- 実行に失敗した申請には「再実行」と「取り下げ」を出す。

## 6. 監査者画面

### 6.1 到着順の監査

| 要素 | 内容 | API |
|---|---|---|
| 集計区間 | 「この回」と「全期間」を切り替える。既定は「この回」 | demo-tools の `GET /v1/demo/runs/current` |
| 概要 | 検査済みの通番とブロック、検査ごとの結果、違反の件数、除外の件数 | `GET /v1/fifo/summary` |
| エントリの表 | 通番、受付時刻、取引ハッシュ、送信者、ブロック位置、判定 | `GET /v1/fifo/entries` |
| 違反の一覧 | 種別、説明、証拠（2 つの Receipt と位置） | `GET /v1/fifo/violations` |
| 除外の一覧 | 未採用のうち理由を確認できたもの。理由、確認したブロック、読んだ値 | `GET /v1/fifo/exclusions` |
| コミット | 範囲、範囲の最後のエントリのハッシュ、L2 の取引 | indexer の `GET /v1/receipt-commitments` |
| 再検査 | 全件を検査し直す | `POST /v1/fifo/run` |

- 違反のある行は色を変える。証拠の Receipt は署名付きの JSON をそのまま見せる。
- 「この回」は、現在のデモ回の開始通番と開始ブロックを `fromSeq`、`fromBlock` に渡す。検査そのものは全期間に対して行われている（07 章 3.3）。
- `DEMO_MODE` でないときは「全期間」だけを表示する。

### 6.2 アドレスの追跡

| 要素 | 内容 | API |
|---|---|---|
| 検索 | アドレスを入力する | `GET /v1/trace/:address` |
| 登録情報 | 所属 VASP、種別、状態、期限、変更履歴 | `GET /v1/trace/:address` |
| 残高 | 現在の残高。ブロック番号を指定すると、その時点の残高 | `GET /v1/trace/:address/balances` |
| 移転履歴 | 相手、金額、トラベルルールの参照 ID、取引ハッシュ | `GET /v1/trace/:address` |
| 氏名 | 「非開示」と表示する | - |
| 開示請求 | 理由を入力して所属 VASP に請求する。承認されると氏名が出る | `POST /v1/disclosures`、`GET /v1/disclosures/:id` |

## 7. 外部ユーザー画面

VASP に登録されていないアドレスのウォレット画面。通常のユーザーと同じ構成にする。利用者向けの画面は左側、検証用の操作とチェーン表示は右側に置く。

Anvil でも設定済みの外部ユーザー用アドレスを表示し、コピーできる。「登録状態は未取得」と表示する。残高は取得しないため「—」と表示する。

デモ環境では、承認済みのユーザーと外部ユーザーのウォレット画面に「テスト取引を送信」を表示する。宛先は本人のアドレス、金額は 0 tJPY。承認済みのユーザーは VASP が代理送信し、取引をビューアーで確認できる。外部ユーザーの送信は Gateway が `SENDER_NOT_ALLOWED` で拒否する。この検証は Anvil でも使える。

| 要素 | 内容 |
|---|---|
| 登録状態 | 「外部ユーザー」「未登録」と表示する。送金が拒否される理由を示す |
| 残高 | tJPY・tUSD の実残高、アドレス、手数料用の ETH 残高 |
| 送金 | 通常のユーザーと同じ宛先・トークン・金額の入力欄。「送る」で L2 に直接送信する |
| 交換 | 通常のユーザーと同じ入力欄。VASP の口座がないため見積もりは取得できない |
| 履歴 | 画面を開いている間の送信結果。金額・宛先・拒否理由を表示する |
| 右側の検証パネル | Gateway 経由の送金、ETH 送金、コントラクト配備、L1 Deposit。RPC エラーと取引ハッシュもここに表示する |

| 操作 | demo-tools の API | 期待する結果 |
|---|---|---|
| L1 から Deposit で L2 のコントラクトを呼ぶ | `POST /v1/attacker/l1-deposit` | L2 のブロックに入るが失敗。`DepositProbe` のカウンタは増えない。L2 の残高は mint 分だけ増える |
| L2 に直接トークン送金 | `POST /v1/attacker/l2-send`（`route: direct`、`action: token-transfer`） | `ledgera: sender not allowed` |
| L2 に直接 ETH 送金 | 同（`action: eth-transfer`） | 同上 |
| L2 に直接コントラクトをデプロイ | 同（`action: deploy`） | 同上 |
| Gateway 経由で送金 | 同（`route: gateway`） | 同上。Receipt は出ない |

- L2 の残高が、取引に必要な残高（10.1 の表）に足りないときは、直接送信のボタンを無効にする。op-reth は規則の判定より先に残高を確かめる。足りないと残高不足のエラーが出て、規則による拒否を見せられない。最初に Deposit を行う。
- エラー文が `ledgera: sender not allowed` を含むときだけ、未登録による拒否と表示する。他のエラーはネットワークが受け付けなかった旨を示す。RPC のエラー文は右側の詳細に表示する。
- Gateway 経由の送金にも、左側で入力した宛先・トークン・金額を使う。

## 8. チェーン表示

右側に常時表示する。4 つのタブを持つ。

### 8.1 取引

| 列 | 内容 |
|---|---|
| 時刻 | ブロックの時刻 |
| 操作 | 関数に応じた操作名（アカウントの登録・停止・停止解除、Gateway 受付ログの記録、トークンの送金・交換など） |
| 操作の対象 | 停止対象などのアドレス。受付ログの記録では対象の受付通番 |
| 送り手 → 受け手 | アドレスの短縮形と、Registry の種別と所属（例: 顧客 / VASP A） |
| 金額 | トークンと数量 |
| 結果 | 成功、または失敗と理由 |
| 確定段階 | `unsafe` → `safe` → `finalized` のバッジ |
| 通番 | Gateway の通番。Deposit は「L1 経由」 |

- 新しい取引が上に入る。L1 属性取引（`L1_ATTRIBUTES`）は既定で隠す。
- 行を開くと、操作の説明、対象、取引の送信元、呼び出し先のコントラクトを表示する。復号した呼び出し、イベント、失敗理由、Gateway 受付証も確認できる。
- 「Gateway 受付ログの記録」は、受付ログのハッシュをチェーンに残す操作。対象の送金の成功を示すものではない。
- 「アカウントの停止」では停止対象を表示する。呼び出し先の `KycRegistry` とは分けて示す。
- データは indexer の `GET /v1/txs`。通番は Gateway の `POST /v1/receipts/lookup` で、表示中の取引ハッシュからまとめて取得する。
- 上部の「取引ビューアー」では、ハッシュ、アドレス、ブロック番号で検索できる。右側の取引詳細から同じ取引をビューアーで開ける。
- ビューアーでは L1 属性取引を既定で除外する。「L1 属性取引を含める」で表示できる。
- ビューアーの一覧と詳細も、チェーン表示と同じ操作名・対象を表示する。

### 8.2 登録簿

「オンチェーンにある情報」と「VASP の DB にある情報」を左右に並べる。

| オンチェーン（誰でも見える） | | | | | VASP の DB（その VASP だけ） |
|---|---|---|---|---|---|
| アドレス | VASP | 種別 | 状態 | 有効期限 | 氏名 |
| `0x12…ab` | VASP A | 顧客 | 有効 | 2027/1/1 0:00:00 UTC | 佐藤 太郎 |
| `0x34…cd` | VASP B | 顧客 | 遮断 | 無期限 | Lim Wei |

- 左は indexer の `GET /v1/registry/accounts`。
- 登録の有効期限は UTC で表示する。`validUntil` が 0 の登録済みアカウントは「無期限」と表示する。
- 右は各 VASP の `GET /v1/admin/addresses`。列の見出しに「チェーンには載らない」と書く。
- 右の列は表示の切替ができる。隠すと、チェーンから見える情報だけになる。
- `DEMO_MODE` のときは、既定で現在のデモ回に登録されたアドレスだけを表示する。indexer に `registeredFromBlock`（回の開始ブロック）を渡す。「全期間」に切り替えると、運営側のアカウントと過去の回のアドレスも出る。

### 8.3 L1

| 要素 | 内容 |
|---|---|
| safe なブロック | L1 に Batch が公開された L2 ブロックの番号 |
| Batcher | Sepolia Etherscan の batcher アドレスのページへのリンク |
| Deposit | 外部ユーザーが送った Deposit の L1 取引と、対応する L2 取引 |

### 8.4 ネットワーク

| 要素 | 内容 |
|---|---|
| ブロック高 | 最新の L2 ブロック |
| 規則 | 有効か無効か。Registry のバージョン |
| Gateway | 最新の受付通番、受付ログを記録済みの通番、キューの長さ |
| Sequencer | 冗長化構成のとき、3 台の状態とリーダー |

## 9. デモ操作

右側のデモ・検証用パネルにある「デモ操作」から開く。`DEMO_MODE` のときだけ表示する。

| 操作 | 効果 | API |
|---|---|---|
| 次の 2 件の順序を入れ替える | Gateway の仕掛けを 1 回分有効にする（04 章 12 節） | demo-tools の `POST /v1/demo/reorder-next` |
| 仕掛けの状態 | 待機中、保留中、完了 | demo-tools の `GET /v1/demo/state` |
| 現在のデモ回 | 回の番号、開始時刻、開始通番、開始ブロック | demo-tools の `GET /v1/demo/runs/current` |

- Sequencer の停止（場面 7）は画面から行わない。`mise run ha-kill-leader` を端末で実行する。
- 新しいデモ回も画面から作らない。`mise run demo-seed` を端末で実行する。

## 10. demo-tools

デモ専用のサービス。`DEMO_MODE=true` でなければ起動しない。

### 10.1 API

| メソッド | パス | 内容 |
|---|---|---|
| GET | `/v1/attacker/status` | アドレス、Registry の状態、tJPY・tUSD の実残高（`balances`）、L1 と L2 の ETH 残高、`DepositProbe` のカウンタ、操作ごとに必要な残高 |
| POST | `/v1/attacker/l1-deposit` | Sepolia の `OptimismPortal` に Deposit を送る |
| GET | `/v1/attacker/deposits/:l1TxHash` | Deposit の進行 |
| GET | `/v1/attacker/deposits/latest` | 最新のデモ Deposit と L2 の状態 |
| POST | `/v1/attacker/l2-send` | L2 に取引を送る |
| GET | `/v1/issuer/overview` | tJPY の発行状況、VASP の自己勘定残高、デモでの発行履歴を返す |
| POST | `/v1/issuer/mint` | 発行体の鍵で tUSD を発行する |
| GET | `/v1/treasury/:vasp` | tJPY 発行体のアドレス、自己勘定のアドレスと残高を返す |
| POST | `/v1/treasury/:vasp/issue` | 発行体が VASP の自己勘定に tJPY を発行する |
| POST | `/v1/treasury/:vasp/deposit` | VASP の自己勘定から自社の顧客に tJPY を振り替える |
| POST | `/v1/demo/reorder-next` | Gateway の `POST /admin/demo/reorder-next` を呼ぶ |
| GET | `/v1/demo/state` | Gateway の `GET /admin/demo/state` を呼ぶ |
| POST | `/v1/demo/runs` | 新しいデモ回を作る。`mise run demo-seed` が呼ぶ |
| GET | `/v1/demo/runs/current` | 現在のデモ回 |

外部ユーザーの照会と操作、発行体の照会、発行と振替、デモ回の開始には `Authorization: Bearer` で `GATEWAY_ADMIN_TOKEN` を送る。

`POST /v1/issuer/mint`

```json
{ "token": "tUSD", "to": "0x…", "amount": "1000000000" }
```

- 発行体（issuer）の鍵で `LedgerToken.mint(to, amount)` に署名し、Gateway の `/rpc` に送る。
- 取り込みが確認できると `txHash` と `status: "confirmed"` を返す。
- 同じ `Idempotency-Key` と同じ発行内容で再送すると同じ取引を照合する。同じキーで発行内容が変わった場合は 409 を返す。

`POST /v1/treasury/:vasp/issue` は `amount` を受け付ける。`POST /v1/treasury/:vasp/deposit` は `to` と `amount` を受け付ける。`:vasp` は `a` または `b`。金額は小数 6 桁の最小単位を文字列で指定する。

- 発行先は指定した VASP の自己勘定。VASP A の自己勘定は、最初に発行するときに VASP A の管理者アカウントで Registry に登録する。
- 振替は自己勘定の鍵で署名し、`LedgerForwarder` 経由で `LedgerToken.transfer()` を実行する。宛先は同じ VASP の有効な顧客アドレスに限る。
- 発行と振替は別の取引。それぞれ、取り込みを確認すると `txHash` と `status: "confirmed"` を返す。同じ操作の再試行には同じ `Idempotency-Key` を使う。

`POST /v1/attacker/l1-deposit`

```json
{ "mintEth": "0.001", "action": "probe" }
```

- `OptimismPortal.depositTransaction` をデモ専用の鍵で送る。`mintEth` は 0.001 ETH。`Idempotency-Key` が同じ場合は保存済みの署名取引を再利用する。
- `action` が `probe` なら、`to` は `DepositProbe`、`data` は `poke()`。`none` なら `to` は attacker 自身、`data` は空。
- 宛先をトークンにする `action` は用意しない。トークンへの送金は、標準の実行層でもトークンの検査で失敗する。実行層の規則が効いた証拠にならない（02 章 9.1）。
- `depositTransaction` の L2 側のガス上限（`_gasLimit`）は 200,000 を明示する。L2 での見積もりは呼ばない。未登録の送信者では見積もりが失敗するため。
- L2 側の取引ハッシュは L1 のレシートの `TransactionDeposited` ログから求める。viem の `viem/op-stack` の `getL2TransactionHashes` を使う。

`GET /v1/attacker/deposits/:l1TxHash`

```json
{
  "l1TxHash": "0x…",
  "l1Status": "confirmed",
  "l2TxHash": "0x…",
  "l2Status": "failed",
  "l2BalanceWei": "1000000000000000",
  "probeCountBefore": "0",
  "probeCountAfter": "0"
}
```

- `l2Status` は `pending`（まだ L2 に入っていない）、`failed`、`success`。
- `probeCountBefore` は Deposit を送った時点、`probeCountAfter` は現在の `DepositProbe.count(attacker)`。規則が効いていれば同じ値になる。

`POST /v1/attacker/l2-send`

```json
{ "route": "direct", "action": "token-transfer", "toAddress": "0x…", "token": "tJPY", "amount": "7500000" }
```

| `route` | 送信先 |
|---|---|
| `direct` | op-reth の RPC（`L2_DIRECT_RPC_URL`）。rpc-proxy を通さない |
| `gateway` | Gateway の `/rpc` |

| `action` | 取引 |
|---|---|
| `token-transfer` | 指定したトークンの `transfer(toAddress, amount)` |
| `eth-transfer` | 宛先に 1 wei を送る |
| `deploy` | 最小のコントラクトをデプロイする |

トークン送金では `toAddress`、`token`（`tJPY` または `tUSD`）、`amount`（最小単位の正の整数）を指定できる。省略時は自分宛てに 1 tUSD を送る。他の操作ではこの 3 項目を指定できない。

応答。

```json
{ "accepted": false, "error": { "code": -32000, "message": "ledgera: sender not allowed: 0x…" } }
```

取引の作り方。

- EIP-1559、priority fee 1 wei。Gateway の形式検査を通し、登録状態の検査で止まることを見せるため。
- `gas`、`nonce`、手数料をすべて明示し、手元で署名して `eth_sendRawTransaction` で送る。`eth_estimateGas` を呼ばない。未登録の送信者では見積もりの段階でエラーになり、プールや Gateway に届かないため。
- `maxFeePerGas` は `ATTACKER_MAX_FEE_PER_GAS_WEI`（既定 3 gwei）。共通の `MAX_FEE_PER_GAS_WEI`（100 gwei）は使わない。
- トークン送金は指定した宛先に送る。ETH 送金は attacker 自身に 1 wei を送る。いずれも attacker の鍵で署名する。発行体の取引は Gateway に送る。

手数料を別に決める理由。op-reth のプールは、規則の判定より先に標準の検証を行う（02 章 6.4）。標準の検証は、残高が `gas × maxFeePerGas + value` 以上であることを求める。外部ユーザーの L2 残高は Deposit の mint（0.001 ETH）だけ。

| `action` | `gas` | 必要な残高（3 gwei） | 100 gwei の場合 |
|---|---:|---:|---:|
| `token-transfer` | 100,000 | 0.0003 ETH | 0.01 ETH |
| `eth-transfer` | 100,000 | 0.0003 ETH ＋ 1 wei | 0.01 ETH ＋ 1 wei |
| `deploy` | 200,000 | 0.0006 ETH | 0.02 ETH |

- 3 gwei なら、3 つとも 0.001 ETH で足りる。100 gwei では残高不足で落ち、規則のエラーにならない。
- 3 gwei は Gateway の形式検査（`maxFeePerGas >= base fee × 2 + 1`）も通る。L2 の base fee は genesis で 1 gwei。DevNet の取引量では上がらず、空のブロックが続くと下がる。
- L1 データ手数料は 0 なので、必要な残高に加えない（02 章 2 節）。

送る前の確認。標準の検証のエラーを、規則による拒否と取り違えないために行う。

- attacker の L2 残高が、上の表の必要な残高以上である。
- `maxFeePerGas` が `現在の base fee × 2 + 1` 以上である。
- どちらかを満たさなければ送らず、409 `ATTACKER_NOT_READY` を返す。`details` に不足の内容を入れる。

`POST /v1/demo/runs`

本文なし。新しいデモ回を作る（[09-flows.md](09-flows.md) の 9 節）。

1. 回の番号を 1 増やす。
2. Gateway の `GET /v1/log/head` と L2 の最新ブロックから、開始通番（最新の通番 + 1）と開始ブロック（最新のブロック + 1）を決める。
3. 登場人物を作る（[10-dev-ops.md](10-dev-ops.md) の 5 節の表）。各 VASP の API を、申込、KYC の承認、発行の順に呼ぶ。メールアドレスは `<名前>.r<回の番号>@example.com`。
4. すべての登場人物が揃うと回を公開する。途中の回が残っている場合は、同じ番号と開始位置で再開する。

- 登場人物の氏名とメールアドレスは保存しない。メールアドレスは回の番号から決まる。個人情報を持つのは VASP だけにする。

`GET /v1/demo/runs/current`

```json
{
  "run": 3,
  "startedAt": "2026-11-19T03:00:00Z",
  "startSeq": "412",
  "startBlock": "20510",
  "emailSuffix": ".r3@example.com"
}
```

デモ回が 1 つもないときは 404 を返す。画面は「全期間」で表示する。

### 10.2 設定

| 環境変数 | 説明 |
|---|---|
| `PORT` | 8660 |
| `DEMO_MODE` | true でなければ起動時に終了する |
| `DATABASE_URL` | スキーマ名は `demo`。回を `runs` に、発行・振替などの署名済み取引を `mint_requests` に保存する |
| `DEPLOYMENTS_FILE` | |
| `L1_RPC_URL`、`L2_RPC_URL`、`GATEWAY_URL` | `L2_RPC_URL` は読み取り用。rpc-proxy を指す |
| `L2_DIRECT_RPC_URL` | op-reth の URL。外部ユーザーの直接送信だけに使う |
| `ATTACKER_PRIVATE_KEY` | |
| `ATTACKER_MAX_FEE_PER_GAS_WEI` | 外部ユーザーの取引の `maxFeePerGas`。既定は 3000000000（3 gwei） |
| `ISSUER_PRIVATE_KEY` | トークンの発行体の鍵。デモ用振替の代理送信にも使う |
| `VASP_A_TREASURY_PRIVATE_KEY`、`VASP_B_TREASURY_PRIVATE_KEY` | 自己勘定からの振替に署名する鍵 |
| `VASP_A_ADMIN_PRIVATE_KEY` | VASP A の自己勘定を Registry に登録する鍵 |
| `GATEWAY_ADMIN_TOKEN` | |
| `VASP_A_URL`、`VASP_B_URL`、`VASP_A_ADMIN_TOKEN`、`VASP_B_ADMIN_TOKEN` | デモ回の登場人物を作る |

## 11. web の設定

| 環境変数 | 説明 |
|---|---|
| `VASP_A_URL`、`VASP_B_URL` | |
| `VASP_A_ADMIN_TOKEN`、`VASP_B_ADMIN_TOKEN` | |
| `CONSORTIUM_URL`、`CONSORTIUM_ADMIN_TOKEN` | |
| `INDEXER_URL`、`AUDITOR_URL`、`GATEWAY_URL`、`DEMO_TOOLS_URL` | |
| `DEMO_MODE` | `true` のときデモ用の操作と API 中継が有効 |
| `LEDGERA_APP_MODE` | Compose が設定する画面のモード。Anvil では外部ユーザーの状態照会と DevNet 専用の操作を無効にする |
| `WEB_ALLOWED_ORIGIN` | LAN で許可する 1 つのオリジン。スキーム、ホスト、ポートを指定 |
| `AUDITOR_ADMIN_TOKEN` | 開示請求用の認証トークン |
| `BATCHER_ADDRESS` | L1 タブから Sepolia Etherscan へリンクする Batcher のアドレス |
| `ATTACKER_ADDRESS` | 外部ユーザー用アドレス。状態を照会しない環境でも表示する |

## 12. テスト

- API 中継のルート制限、認証情報の扱い、LAN オリジンの照合は `apps/web/test/proxy.test.ts` で検証する。
- デモの通し確認は [09-flows.md](09-flows.md) の場面ごとの「見せる画面」を手で追う。
