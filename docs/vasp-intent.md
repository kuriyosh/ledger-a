# VASP ごとの送信順の検証仕様

[Gateway](gateway.md) が送信順を守ったかを、Gateway の DB に頼らず検証する。各 VASP は送信前に署名済みの送信意図を自社の DB に保存する。Auditor は各社の監査 API から取得した送信意図と、Gateway から Sequencer に届いた受領署名・提出記録・受付証を照合する。

## 何を 1 件と数えるか

1 社につき 1 本のハッシュチェーンを持つ。顧客の送金、交換、自己勘定の振替、管理者の操作を同じ列に並べる。交換の双方の `approve` と顧客の `fill` は、1 回の `executeAll` に含めて順序を固定するので 1 件である。

```mermaid
flowchart LR
    A6["A6"] -->|prevHash| A7["A7 送金"] -->|prevHash| A8["A8 口座停止"]
    B2["B2"] -->|prevHash| B3["B3 交換"]
    A7 -.-> S41["受付 41"]
    B3 -.-> S42["受付 42"]
    A8 -.-> S43["受付 43"]
    S41 --> S42 --> S43
```

送信順は、VASP が必要な承認をそろえて送信を決めた順である。顧客が画面を操作した時刻や、他社との間での先着順は示さない。`vaspSeq` はこの順序を表す番号で、送信元の Forwarder nonce、支払い口座の EVM nonce、全体の受付通番 `seq` とは別に管理する。

## 依頼の識別と再送

クライアントは依頼ごとに UUIDv7 の `requestId` を発行し、再送には同じ値を使う。自動処理では依頼元の VASP が発行する。別途 `Idempotency-Key` は要求しない。ID に含まれる時刻は順序の判定には使わない。

VASP は受付時に `(vaspId, requestId)` を一意に保存し、認証済みの依頼者、操作種別、正規化した依頼内容にひも付ける。同じ依頼者・同じ内容の再送には既存の状態を返す。内容が異なれば `409 Conflict` とし、他の依頼者には既存の情報を開示しない。トラベルルールの承認待ちでも識別でき、再送によって新しい通番や署名を作らない。

## ハッシュと署名

VASP は [ForwardRequest](../packages/shared/src/forward-request.ts) への署名を終えてから、[LedgerForwarder](../contracts/src/LedgerForwarder.sol) の `execute` または `executeAll` に渡す完全な calldata を ABI エンコードする。これを `input` とする。関数セレクタ、送信元、宛先、値、ガス上限、期限、データ、各署名、配列の順序がすべて含まれる。

Forwarder の ABI では nonce が暗黙なので、署名者ごとの開始 nonce をハッシュ計算に明示する。通貨交換では `sender` が顧客、2 番目の署名者が同じ VASP の自己勘定である。各操作の nonce は順に `firstNonce`、`makerNonce`、`firstNonce + 1` で、期限は共通とする。Gateway が後から決める外側の nonce、ガス単価、支払い口座は含めない。

```text
firstNonce : uint256
input      : bytes
単独操作: payloadHash = keccak256(abi.encode(firstNonce, input))
通貨交換: payloadHash = keccak256(abi.encode(firstNonce, makerNonce, input))  // makerNonce: uint256

EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)
VaspIntent(uint32 vaspId,bytes16 requestId,uint64 vaspSeq,bytes32 prevHash,address sender,bytes32 payloadHash,uint48 deadline)

intentHash = keccak256(0x1901 || domainSeparator || hashStruct(VaspIntent))
```

ドメインは `name = "ledgerA VASP Intent"`、`version = "1"`、`chainId` は対象チェーン、`verifyingContract` は配備済み Forwarder、`salt` は Genesis で固定したネットワーク固有の `bytes32` とする。`requestId` は UUID のハイフンを除き、左から順に 16 バイトに復号する。`sender` は元の署名者、`deadline` は内側の依頼と同じ Unix 秒である。JSON の文字列表現はハッシュ化しない。

各社とも `vaspSeq = 1`、`prevHash = bytes32(0)` から始める。2 件目以降は直前の **`intentHash`** を `prevHash` に入れる。取り消しや期限切れでも連鎖を巻き戻さない。VASP はこの EIP-712 ダイジェストに専用の順序署名鍵で署名する。送信元の署名は操作の承認、VASP の署名は自社の送信順の証明であり、互いに代用できない。

Genesis には各 VASP の順序署名鍵のアドレスと、全社共通の Gateway 支払い口座を登録する。依頼元の特定には外側の送信者ではなく、署名を検証した `VaspIntent.vaspId` を使う。鍵を更新する場合はコンソーシアムの認可と適用位置をネットワークに記録し、過去の署名は各記録時点の公開鍵で検証する。鍵の更新で通番や直前ハッシュはリセットしない。

### ハッシュの照合例

[既存の署名テスト用データ](../packages/shared/test/vectors/forward-request.json)の `message` と `signature` を使う。`nonce` は `firstNonce` として取り出し、残りのフィールドと署名を `execute` に渡す。テストに限り `salt` は全ゼロとする。この例はエンコードの照合用で、送信が許可される業務操作の例ではない。

```text
chainId           = 31337
verifyingContract = 0x0000000000000000000000000000000000001400
vaspId            = 1
requestId         = 0193f836-a000-7000-8000-000000000001
vaspSeq           = 1
prevHash          = bytes32(0)
sender            = 0x6813Eb9362372EEF6200f3b1dbC3f819671cBA69
firstNonce        = 0
deadline          = 1800000000
payloadHash       = 0x03435eec67d16baebe65546eee825fd6384366f8761e420f2c252ef79ef9410f
intentHash        = 0x2860aa0b269853561c47abd482b8555f3a36d706f71ddc6230615db7af864105
```

## 各 VASP の送信意図ログ

VASP は自社の DB でハッシュチェーンの末尾行をロックする。署名済みの `VaspIntent` と `intentHash` の追記、末尾の更新、`requestId` に対応する再送用データの保存を 1 トランザクションで行う。`(vaspId, vaspSeq)` と `(vaspId, requestId)` をそれぞれ一意にする。業務処理に使う DB ロールには、署名済みログを更新・削除する権限を与えない。

コミット後に Gateway に送る。送信結果や再試行回数はログと別に管理する。保存直後に停止しても、再起動時に未送信分を同じ通番・署名で再送する。取り消し、期限切れ、拒否のいずれでも元の行は残す。

## 監査人向けの読み取り専用 API

Auditor は各 VASP の `/vasp/v1/audit/intents` を直接読む。[監査サービスの接続設定](../services/auditor/src/index.ts)と同様に接続先を会社ごとに固定し、ログの読み取りだけを許可する専用の Bearer トークンを使う。開示請求や管理操作の権限は与えない。VASP は自社の記録だけを返し、リクエストで他社の `vaspId` を選べないようにする。

| GET | 応答 |
| --- | --- |
| `/vasp/v1/audit/intents/head` | `vaspId`、`vaspSeq`、`intentHash` と、この 3 項目に対する順序署名鍵の署名。空のときは通番とハッシュを 0 とする。 |
| `/vasp/v1/audit/intents?fromSeq=7&throughSeq=50&limit=100` | 両端を含む指定範囲から `vaspSeq` 昇順に、最大 `limit` 件（上限 1,000 件）の `VaspIntent`、`intentHash`、順序署名を返す。 |

末尾の署名には上記のドメインと `VaspIntentHead(uint32 vaspId,uint64 vaspSeq,bytes32 intentHash)` を使う。監査 API は取引本文、送信元の操作署名、顧客名、住所、社内の顧客 ID、トラベルルール電文を返さない。`sender` は順序署名の検証に必要なアドレスであり、氏名との対応は別の開示手続きに従う。

Auditor は取得開始時の署名付き末尾を自分の DB に保存し、その通番を `throughSeq` に固定する。前回検証した末尾の次から取得し、各署名、通番の連続性、`prevHash`、最後の `intentHash` を確認してから検証済みの位置を進める。API が停止している場合や途中のページを取得できない場合は「未検証」とし、空のログや違反なしとは扱わない。ほかの VASP の照合と送金処理は継続する。

## Gateway 経由の登録と提出

以下の `ledgera_*` は [Sequencer の RPC](../chain/execution/rpc.ts) である。意図の登録、受領記録、事前実行の拒否記録、取り消し、照会は EVM 取引を発生させない。各書き込みはリーダーが直列化し、[Raft ジャーナル](../chain/execution/raft.ts)への記録後に応答する。全体の `seq` を消費するのは取引の受付だけである。

| 経路 | 入力と処理 |
| --- | --- |
| VASP → Gateway `POST /v1/relays` | 自社 DB に保存した `VaspIntent`、順序署名、`firstNonce`、交換時は `makerNonce`、`input` を渡す。Gateway は認証した VASP、順序署名、`payloadHash` を照合する。`(vaspId, requestId)` に対して同じ `intentHash` の再送だけを認める。 |
| Gateway → `ledgera_ackIntent` | `VaspIntent`、順序署名、Gateway の支払い鍵による `GatewayAck(bytes32 intentHash)` の署名を送る。Sequencer は両署名、次の登録通番、直前ハッシュを検査し、意図と受領を一度の Raft 書き込みで記録する。取引本文は含めない。 |
| Gateway → `ledgera_rejectIntent` | Gateway が事前実行の Revert を `GatewayRejection(bytes32 intentHash,bytes32 blockHash,uint256 gasLimit,bytes32 reasonHash)` として支払い鍵で署名する。`blockHash` は事前実行した確定ブロック、`reasonHash` は同時に送る定義済みエラーコードの UTF-8 バイト列の Keccak-256 とする。 |
| Gateway → `ledgera_submitIntent` | `intentHash`、`firstNonce`、交換時は `makerNonce`、署名済み生取引 `rawTx`、支払い鍵による `GatewaySubmission(bytes32 intentHash,bytes32 txHash)` の署名を渡す。`txHash = keccak256(rawTx)`。Sequencer は以下の検査後、受付証を返す。 |
| VASP → Gateway → `ledgera_cancelIntent` | 順序署名鍵による `CancelIntent(bytes32 intentHash,bytes32 reasonHash)` の署名を送る。未受付の先頭に限り取り消せる。理由は定義済みのコードから計算し、自由記述や個人情報を載せない。 |
| VASP・Auditor → `ledgera_getIntent` / `ledgera_getIntentLog` | `intentHash`、`(vaspId, requestId)` または `(vaspId, vaspSeq)` で状態を照会する。監査用には記録位置を指定し、全社分の署名付き記録を連続して取得できる。 |

受領・拒否・提出・取り消しの署名も上記のドメインを用い、型名で区別する。同じ登録の再送には元の受領記録を返す。同じ会社で同じ `requestId` または同じ通番に異なるハッシュを登録することはできない。欠番や直前ハッシュの不一致も拒否する。どの依頼も Gateway に到着した順に採番し直さない。

Gateway は A7 より先に A8 が届いても、A8 の受領登録を保留し、VASP に不足する通番を知らせる。VASP は自社ログから A7 を再送する。到着時に期限を過ぎていても受領を記録し、実行に回さず失効処理を行う。A7 の受領登録後は、その処理結果を待つ間に A8 の受領も登録できる。

Gateway は受領を記録した未解決の先頭について[事前実行](gateway.md#事前実行と利用者への通知)を行う。拒否の記録後は `422` と署名付きの拒否理由、取引の受付後は `200` と Sequencer の受付証を返す。受領記録があり結果待ちなら `202` と受領署名を返す。欠番で未登録なら `409` と `expectedVaspSeq` を返し、受領済みとは扱わない。VASP は Gateway の応答を失っても、`ledgera_getIntent` で直接照会できる。

## Sequencer が受け付ける条件

Sequencer は各社について、最後に登録した通番と、次に提出できる通番を別々に持つ。A7 が未受付でも A8 を登録できるが、A7 を処理するまで A8 は提出できない。

1. **提出者と順序**。Gateway の提出署名、対応する登録・受領記録、次に提出できる通番を照合する。後続の先出しは `OUT_OF_ORDER` として、提出署名、対象ハッシュ、期待した通番、記録位置を残す。認証に失敗した通信は Gateway の違反と判定しない。
2. **実際の取引との一致**。生取引から復元した署名者が指定の支払い口座で、宛先が Forwarder、`value = 0` であることを検査する。`rawTx` から取り出した calldata と署名者ごとの開始 nonce で `payloadHash` を再計算する。署名者、期限、各依頼の署名、所属、[許可する呼び出し](gateway.md#ガス代を払わずに管理権限を行使する方法)も照合する。内容の不一致は `PAYLOAD_MISMATCH` として拒否する。
3. **受付**。[通常の受付検査](../chain/execution/sequencer.ts)も通った場合だけ、`(vaspId, requestId, vaspSeq, intentHash, firstNonce, txHash, seq)` と提出署名を、署名付き受付証・生取引と**同じ Raft 書き込み**で記録する。受付の成功と同時にその会社の次の提出を許可する。ブロック確定までは待たない。

支払い口座からの取引や Forwarder 宛ての取引を通常の `eth_sendRawTransaction`、`ledgera_sendRawTransaction` で受け付けてはならない。JSON-RPC の一括送信にも同じ検査を適用する。別コントラクト経由での代理実行を防ぐため、Forwarder 自身も `execute` と `executeAll` の直接の呼び出し元を登録済みの支払い口座に限定し、継承した `executeBatch` は無効にする。

## 事前実行で拒否したとき

Gateway は事前実行の判定について信頼する。Sequencer は同じ EVM 呼び出しを繰り返さず、Gateway の署名、確定ブロック、理由コード、受領記録、当該 VASP の未解決の先頭であることを検査する。拒否の記録と次の通番への更新は同じ Raft 書き込みで行う。受付、拒否、取り消し、失効のうち最初に記録された結果を確定し、後から別の結果で上書きしない。

たとえば A7 が事前実行で Revert した場合、Sequencer は A7 を `rejected` として記録する。A7 の `vaspSeq` と `intentHash` は残るが、`txHash` も全体の `seq` も発行しない。Gateway は記録を確認してから A8 を提出できる。A7 の同じ依頼が再送されても再実行せず、元の拒否結果を返す。送金元のトークン残高不足による Revert は拒否の対象だが、RPC のタイムアウト、Gateway のガス代不足、順序違反はこの拒否理由に使えない。

## 先頭が進まないとき

| 状況 | 記録と次の提出の扱い |
| --- | --- |
| 取引提出前の通信断、会社別の予算不足、事前実行 RPC の障害 | 未解決のまま残す。Gateway は理由を報告できるが、単独で飛ばせない。共通口座が使える限り、ほかの会社の処理は続ける。 |
| VASP が取り消した | `cancelled` と署名を残して次へ進む。受付と競合した場合は Raft で先に記録したものだけを有効とする。 |
| 確定ブロックの時刻が `deadline` を超えた | Sequencer が未受付の先頭を `expired` として記録し、根拠となるブロック高とハッシュを残す。Gateway の時計だけでは失効させない。 |
| 受付や拒否の応答が失われた | `ledgera_getIntent` で照会し、記録済みなら元の結果を返す。未解決なら同じ内容で再試行する。処理済みの意図に対する新たな提出は拒否する。 |
| 受付後に Revert・除外 | 受付通番を維持する。送信順の違反ではない。再依頼は結果を照合したうえで新しい `requestId` と通番を使い、元の依頼との対応を VASP に残す。 |

取り消しや失効によって未使用の署名が別の経路で実行されないよう、同じ `(sender, payloadHash)` を別の意図として再登録しない。VASP は同じ送信元の未解決な Forwarder nonce を別の依頼に割り当てない。署名済みの期限や内容を変える場合も新たな依頼とし、送信元の承認からやり直す。

この方式では、先頭が止まると同社の緊急の口座停止も待つ。先に未受付分を署名付きで取り消すか、独立したコンソーシアムの遮断手続きを使う。Gateway に順序を変更する特例は設けない。

## ネットワーク記録と監査

Sequencer は Gateway 経由で受け取った署名付き意図と受領記録、署名付きの事前実行拒否、認証済みの提出結果、取り消し、失効をネットワークの監査ログに追記する。各記録に連続する記録番号、直前の記録ハッシュ、種別、署名対象のデータと署名を含める。Sequencer は記録番号と記録ハッシュに専用の署名型で署名する。記録番号は監査ログの欠落検出用であり、取引の受付順には使わない。

[ブロック確定記録](../chain/execution/sequencer.ts)に監査ログの末尾番号とハッシュを含め、各ノードが再生時に照合する。Sequencer は確定したブロックハッシュと監査ログの末尾をまとめて署名し、Auditor と VASP が独立に保存する。監査者は既知の最新の署名付き末尾と取得範囲を照合する。古い範囲だけを見て未提出がないとは判定しない。ブロックヘッダーの `extraData` は全体の受付ハッシュ専用のままとする。[任意の Ethereum 公開](../chain/execution/publication.ts)で監査も再現する場合は、前回の確定記録以降の監査記録と対応する受付を元の記録順で収録する。未受付の取引本文や個人情報は公開しない。

[Auditor](../services/auditor/src/checks.ts) は Gateway を経由せず、次の順に照合する。

1. ネットワークの監査ログを確定記録の末尾と照合する。各 VASP の検証済みログとネットワークの受領記録を `(vaspId, vaspSeq)` で突き合わせ、`requestId` と `intentHash` の一致を確認する。異なる時点の末尾は再取得して比較する。同一通番の分岐、保存済みの末尾からの巻き戻り、途中の欠落を検出した場合は証拠を保存し、それ以降を検証済みにしない。
2. 各社のローカル DB に記録された送信順から、署名と処理順を検証した事前実行の拒否、正当な取り消し・失効だけを除く。全体の受付証を `seq` 順に読んでその会社の分だけを取り出し、登録順の先頭から一致するかを確かめる。共通口座の各受付に対応する意図が 1 件だけあり、生取引・提出署名・受付証のハッシュが一致することも確かめる。
3. 未解決分を「VASP に記録あり・ネットワークに受領記録なし」「受領済み・未提出」「提出の検査に通らず未解決」に分ける。所定の待ち時間を超えたものは末尾の 1 件でも通知する。失効後も未提出だった事実や逆転を試みた記録は消さない。
4. 受付後は[全体の FIFO 監査](architecture.md#受付順の監査)で、ブロック内位置、除外、Revert を照合する。

証明できるのは、監査人が取得した VASP の署名付き送信順と、Sequencer が観測した署名付き拒否・提出・受付の順序である。拒否の署名は Gateway がその判定を報告した証拠であり、取引本文を持たない監査者が Revert を再現できるわけではない。Gateway 内部の送信時刻や通信経路での消失は証明できない。受領署名のない依頼は、VASP が本文を送らなかったのか、通信障害か、Gateway が応答しなかったのかを区別できない。監査では未達と不正を区別する。また、ネットワークにも Auditor にも一度も届かなかった末尾を VASP が削除した場合、ローカル DB のハッシュチェーンだけでは検出できない。

## 開発環境での確認

Auditor の `GET /v1/intents/summary` は、確定したネットワーク記録と各社の署名付き末尾を照合した結果を返す。`verified` は照合済み、`pending` は未解決、`unverified` は未検証、`inconsistent` は記録の不一致、`violations` は提出を拒否した記録があることを示す。通信障害と順序違反は区別する。署名付き末尾は `auditor.intent_heads`、未解決の初回観測時刻は `auditor.intent_pending` に保管する。

開発環境の鍵は Genesis で固定する。稼働中の鍵更新、独立した DB ロールへの権限分離、VASP 側での確定署名の独立保管は運用上の課題である。開発用 DB は署名済みログへの更新・削除・全件消去をトリガーで拒否するが、DB 所有者に対する保護にはならない。

## 監査試験

| 入力・障害 | 期待結果 |
| --- | --- |
| `A7 → B3 → A8`、`B3 → A7 → A8` | 両方とも正常。会社間で `vaspSeq` の大小を比較しない。 |
| A7 の事前実行で Revert、拒否応答が消失 | 再照会で元の拒否理由を取得できる。A7 に全体の受付通番はなく、拒否記録の後に A8 を受け付ける。 |
| A7 の事前実行で RPC がタイムアウト | A7 を拒否扱いにせず、A8 は未提出のまま待つ。 |
| A7 が未処理のまま A8 を提出 | `OUT_OF_ORDER` の証拠が残る。A8 の受付証は発行されない。後から正順で提出しても試行記録が残る。 |
| 送信元、金額、管理操作、交換の配列順のいずれかを変更 | 元の署名またはハッシュと一致せず、受付前に拒否される。 |
| 同じ通番への二重登録、別会社・別ネットワークでの署名再利用 | 登録先の連鎖は進まない。同一依頼の再送だけが元の結果を返す。 |
| VASP が A7 の保存直後に停止 | 監査 API で取得した A7 とネットワーク側の末尾 A6 の差を検出する。再起動後に同じ A7 を再送し、二重登録しない。 |
| Gateway が最後の 1 件だけを転送しない | 次の登録がなくても、VASP 側の記録とネットワーク側の受領署名の有無から未解決を検出する。 |
| 監査 API の認証失敗、途中の欠番、末尾の巻き戻り | 検証位置を進めない。取得不能と、取得済みの署名に反する記録を区別する。 |
| 取り消しと提出の競合、リーダー交代、ログ再生 | 受け付けた依頼を取り消さず、取り消した依頼を受け付けない。各社の末尾と次の提出可能番号が一致する。 |
