# アーキテクチャ

ledgerA の取引は、Sequencer が受付を記録し、EVM で実行し、ブロックの確定記録を Raft で複製する。Ethereum は監査用データの公開先で、ledgerA のブロックを決める合意には参加しない。以下は [Raft 開発ネットワーク](../README.md#raft-開発ネットワーク)の構成である。

## 全体構成

![業務サービスから Sequencer への送信、受付とブロック確定の 2 回の Raft 書き込み、待機ノードの同期、監査と Ethereum への公開](figures/raft-overview.drawio.svg)

[全体構成図](figures/raft-overview.drawio.svg)をダウンロードして draw.io で開くと、図形や接続線を編集できる。

### 取引の送信

以下は開発ネットワークの実装を示す。管理操作を含む VASP 発取引のガス代をインフラ運営者が負担する構成は[Gateway の構成](gateway.md)を、受付前の順序を監査する方法は[VASP ごとの送信順の検証仕様](vasp-intent.md)を参照。

```mermaid
flowchart LR
  A[VASP A] <-->|トラベルルール| B[VASP B]
  A & B -->|署名付き送信意図| G[Gateway]
  G -->|受領・拒否・代理送信| S[Sequencer]
  I[発行体・コンソーシアム] -->|直接送信| S
  U[Auditor] -->|送信順の検証| A & B & S
```

Web は操作ごとに許可した API だけを中継する。VASP は顧客の送金依頼を DB に保存し、必要な場合は受取側の VASP に承認を求める。氏名や住所を含む電文は両社の間で交換する。

VASP は預かっている顧客鍵で送金依頼に署名し、自社の順序署名鍵で送信意図に署名する。別の VASP の顧客に送る場合は、受取側の署名付き承認も添える。送信意図は Gateway に渡す前に自社 DB に記録する。

管理者による登録も同じ経路を使う。Gateway が各社の送信順に従って `LedgerForwarder` を呼ぶ EIP-1559 取引に署名し、全社共通の口座からガス代を払う。発行体とコンソーシアムはそれぞれの鍵で直接送信する。どの経路も HAProxy を通してリーダーの RPC に送り、全体の受付順は Sequencer が決める。

### ブロックの生成と読み取り

![Sequencer の確定記録と各ノードの状態、Indexer・監査サービス・公開処理への読み取り経路](figures/architecture-reads.drawio.svg)

| 構成要素 | 読み書きするもの |
| --- | --- |
| Sequencer（TypeScript） | 受付証を作り、受付記録とブロックの確定記録を etcd に書く。実行プロセスとは標準入出力で JSON を 1 行ずつ交換する。 |
| 実行プロセス（Rust） | Reth の `EthEvmConfig` と REVM で取引を直列に実行する。ブロック、実行計画、実行レシートと状態スナップショットを各ノードの MDBX に保存する。 |
| etcd | Raft で 3 メンバーにログを複製する。各ノードが持つ EVM の状態全体や、業務 DB を複製するわけではない。 |
| Indexer | ブロックとイベントを PostgreSQL に取り込み、取引や登録状態、過去の残高を検索できるようにする。DB の同期は確定より遅れることがある。 |
| 監査サービス（Auditor） | Sequencer の受付ログとブロックを独立に読む。アドレスの履歴は Indexer を、氏名の開示は所属 VASP を参照する。 |
| 公開・再構築ツール | 確定済みデータを RPC から取得して Ethereum に投稿する。検証側は公開データと Genesis から再実行する。常設の投稿プロセスは起動しない。 |

## 業務サービスとコントラクト

| 構成要素 | 役割 |
| --- | --- |
| VASP A・B | 顧客の本人確認、鍵の保管、送金・交換の受付、トラベルルール電文の交換、AML アラートの検知。スワップの相手方は所属 VASP の自己勘定。レートは各社が設定し、管理者が申請ごとに承認する。 |
| Gateway | 各 VASP の依頼を受領し、事前実行、ガス代の負担、代理送信を担う。 |
| `demo-tools` | 発行体の鍵で tJPY・tUSD を発行し、自己勘定の登録・振替は所属 VASP に依頼する。 |
| コンソーシアム・`ConsortiumSafe` | 口座遮断などの申請を処理する。構成員 3 人中 2 人の承認を求める。これは業務上の承認であり、etcd の過半数とは別である。 |
| `KycRegistry` | 口座の所属 VASP・種別・状態・有効期限と VASP の状態を管理する。 |
| `LedgerForwarder` | 依頼の署名と署名者の資格を検証し、呼び出し先に依頼者のアドレスを渡す。 |
| `LedgerToken`・`TravelRuleCompliance` | tJPY・tUSD の発行と移転を処理する。異なる VASP の顧客間では、送金内容と受取側の承認が一致するかを確かめる。 |
| `AtomicSwap` | 見積もりの署名、期限、再利用を検査し、両通貨を 1 件の取引で移転する。 |

## 取引を検査する箇所

![外側の取引は受付時と実行直前に検査し、内側の依頼と資産移転はコントラクトで検査する](figures/validation-layers.drawio.svg)

| 検査する時点 | 対象と条件 | 通らない場合 |
| --- | --- | --- |
| VASP への依頼後 | 宛先の保有資格、トラベルルールの要否、受取人の照合、代理送信の事前実行 | 送信前に失敗するか承認を待つ。受付通番はない。 |
| Sequencer の受付 | 外側の署名、チェーン ID、重複、Genesis の許可リスト、nonce、ガス、未処理分を含む必要資金、確定状態での KYC | RPC が拒否を返す。受付証は発行しない。 |
| 各取引の実行直前 | ブロック内の先行取引を反映した状態で送信口座と所属 VASP の有効性、期限、nonce、資金などを再確認 | 無効な取引は理由付きで除外する。受付記録は残るが実行レシートはなく、除外自体は nonce を消費しない。 |
| EVM 実行中 | 代理依頼の署名者、送り手と受け手の保有資格、凍結、承認の内容・期限・未使用性 | Revert は失敗した取引としてブロックに残る。資産移転は取り消されるが、外側の nonce とガスは消費する。 |

実行プロセスは KYC 強制が有効なとき、[RegistryLayout](../contracts/src/libraries/RegistryLayout.sol) のストレージを直接読む。レイアウトやビット位置を変更する場合は [Rust の判定](../chain/execution/src/main.rs#L118)と一致させる必要がある。AML は入金後に VASP が行う監視であり、この実行時の検査とは異なる。

## 受付順と確定

![署名付き受付証の発行とブロック確定は別の Raft 書き込み。Ethereum への公開は確定後](figures/block-finality.drawio.svg)

1. **受付**。リーダーは検査を通った取引に通番を付ける。署名済みの生取引と受付証をまとめ、etcd の過半数が書き込みに合意してから応答する。FIFO の基準はこの通番で、ブラウザや HTTP の到着時刻ではない。
2. **候補の選択**。毎秒、未処理の先頭から最大 200 件を選ぶ。宣言ガスの合計が 6,000 万を超える手前で区切る。残り枠に小さい取引が入っても先に処理しない。
3. **仮実行**。確定状態を複製して直列に実行し、取引ルート・レシートルート・状態ルートを計算する。ブロックヘッダーの `extraData` には、除外も含めて処理した最後の受付ハッシュを入れる。処理がなければ直前の値を引き継ぐ。
4. **確定**。リーダーはブロックハッシュ、結果全体の SHA-256、時刻、処理済み通番を Raft に記録する。その後、実行プロセスが対応する仮状態を MDBX に保存して反映し、RPC が確定結果を返す。各待機ノードは同じ記録を再生し、結果が一致するかを確かめる。

たとえば通番 41、42、43 のうち 42 が無効になった場合、ブロック内の取引は 41、43 の順に並ぶ。42 が Revert した場合は 3 件とも並び、42 の実行レシートだけが失敗になる。いずれも処理済み通番は 43 である。

## データの保管先と閲覧権限

![個人情報と鍵は VASP、受付と確定のログは etcd、実行状態は MDBX、検索用履歴は Indexer に置く](figures/data-boundaries.drawio.svg)

VASP は氏名・住所・暗号化した顧客鍵を保管し、トラベルルール電文は送付・受取の両社が保管する。台帳にはアドレス、所属、状態、残高、移転、承認の参照 ID が残る。監査者はアドレスを検索できるが、氏名の開示には所属 VASP の承認が必要である。

受付ログには署名済みの生取引が含まれる。Ethereum に公開すると取引の入力も第三者が読める。自動で個人情報を検出したり匿名化したりする機能はない。公開するデータに個人情報や秘密情報を入れてはならない。

## 受付順の監査

![通番ごとに直前のハッシュを含め、最後に処理した受付ハッシュをヘッダーに格納する例](figures/receipt-hash-chain.drawio.svg)

受付証は `seq`、`txHash`、`sender`、`receivedAtMs`、`prevHash` を含む。検証側は [共通の署名定義](../packages/shared/src/receipt.ts)から `entryHash` を再計算する。EIP-712 の名前は `ledgerA Gateway`、バージョンは `1`、`verifyingContract` は Genesis の `receiptSigner` である。この名前と、先頭ハッシュの計算に使う `ledgerA ReceiptLog` は署名と受付履歴の検証に必要な固定値である。

Auditor は `ledgerAReceiptRange` が示す通番範囲とヘッダーの `extraData` を読み、受付証の署名とハッシュ連鎖を照合する。通番と実際のブロック番号・ブロック内位置を比べ、逆転、理由を確認できない未取り込み、受付証がない取引などを報告する。保存済みの確定ブロックとハッシュが異なる場合、Auditor と Indexer は履歴を書き換えずに同期を中断する。

受付証を発行せずブロックにも残らなかった依頼は、この照合からは検出できない。署名付き受付証は処理順を検証する証拠であり、送金成功の証明ではない。

## Sequencer の冗長化

![HAProxy が書き込み権を持つノードを選び、残るノードは各自の MDBX にログを反映する](figures/ha-topology.drawio.svg)

etcd 内部の Raft リーダーと、ブロックを作る Sequencer のリーダーは別の役割である。Sequencer は etcd の `/writer` に 4 秒のリースを取り、約 1 秒ごとに更新する。ローカルで書き込めるのは更新開始から 3 秒間で、書き込みごとに所有者と次のログ番号が未使用であることを同時に確かめる。

- **リーダー停止**。待機中は近くの etcd メンバーから読み、昇格時は最新の合意済み状態まで同期する。HAProxy は `/leader` が HTTP 200 を返すノードに接続する。未処理分は通番を変えずに引き継ぐ。切替中は確定に 2 秒以上かかる場合がある。
- **過半数喪失**。3 メンバーのうち 2 メンバー以上で合意できないと新しい受付や確定はできない。書き込みの成否が不明なら、その場で書き直さず停止し、再起動後にログから判定する。
- **再起動と履歴照会**。MDBX は 100 ブロックごとに状態のスナップショットを保存する。指定高まで後続ブロックを再実行し、起動時は保存したブロックと Raft の確定記録も照合する。ローカルのスナップショットは[バックアップ](../README.md#監視とバックアップ)の代わりにはならない。

## RPC と受付ログ

ホストからの接続先は `http://127.0.0.1:18545`。JSON-RPC は `POST /` と `POST /rpc` で受け付ける。`latest`、`safe`、`finalized` は同じ確定高を指す。`pending` の nonce は受付済みの取引を含むが、未確定の EVM 状態は公開しない。

| 用途 | メソッドと読み方 |
| --- | --- |
| 署名済み取引の送信 | `eth_sendRawTransaction` は取引ハッシュ、`ledgera_sendRawTransaction` は取引ハッシュと受付証を返す。EIP-1559 型のみ。 |
| 受付・確定待ち | `ledgera_getReceipt(txHash)` は受付証。`ledgera_waitForFinality(txHash, timeoutMs)` は実行レシート、除外なら `excluded` を含むオブジェクト、時間切れなら `null`。既定 10 秒、上限 30 秒。 |
| ブロック・取引 | `eth_getBlockByNumber`、`eth_getBlockByHash`、`eth_getTransactionByHash`、`eth_getTransactionReceipt`、`eth_getBlockReceipts`、`eth_getLogs`。 |
| 状態・試行 | `eth_getBalance`、`eth_getCode`、`eth_getStorageAt`、`eth_getTransactionCount`、`eth_call`、`eth_estimateGas`。過去の状態も照会できる。WebSocket と実行トレースは未対応。 |
| 監査・再構築 | `ledgera_getReceiptCommitments(blockTag, limit)` は通番範囲と末尾ハッシュ、`ledgera_getBatch(hexHeight)` は確定した高さの再実行用データを返す。 |
| HTTP での確認 | `GET /leader`、`GET /health`、`GET /v1/status`、`GET /v1/log/head`、`GET /v1/log?fromSeq=1&limit=1000`、`GET /v1/receipts/{hash}`、`POST /v1/receipts/lookup`。 |

## Ethereum への公開と再構築

[公開ツール](../chain/execution/publication.ts)は、確定高ごとにヘッダー、署名済みの生取引を含む受付記録、確定記録を JSON にまとめる。DEFLATE 圧縮後のデータを分割し、専用 EOA から自分宛てに送る取引の calldata に載せる。

| フレームの順序 | 内容 |
| --- | --- |
| 先頭 16 バイト | `LGA1`（4 バイト）、高さ（8 バイト）、分割番号・分割数（各 2 バイト）。整数はビッグエンディアン。 |
| 次の 32 バイト | 圧縮データ全体の Keccak-256。 |
| 残り | 最大 96,000 バイトの本文。 |

**検証**。`mise run raft-build` の後、`L1_URL`、`L1_START_BLOCK`、`PUBLISHER_ADDRESS`、信頼できる `GENESIS_FILE` を環境変数に設定し、`node chain/execution/publication.ts verify` を実行する。投稿者の鍵や etcd を使わず、受付署名、実行結果、ヘッダーと状態ルートを照合する。分割途中のデータが残っていると検証は完了しない。完成したデータだけが並んでいても、その先の未投稿分は別経路で得た最新の確定高・ハッシュと比較しなければ分からない。

**投稿**。同じ設定に `L1_CHAIN_ID`、`PUBLISHER_KEY_FILE`、`SEQUENCER_URL`、`ALLOW_PUBLIC_CALLDATA=yes` を加えたときだけ `node chain/execution/publication.ts publish` を実行できる。公開先のガス代が発生する。1 回の上限は `MAX_FRAMES`（既定 1）。同じ投稿鍵を複数プロセスで共用しない。毎回指定高から再走査し、再編成で消えた部分を次の実行で再投稿する。

## 100 TPS の性能試験

[セットアップ](../README.md#セットアップ)後、リポジトリのルートで各コマンドを個別に実行する。試験ごとに一時鍵、空きポート、独立したデータディレクトリを使う。常設環境や Ethereum には送信しない。

| タスク | 測定する経路 | 障害試験 |
| --- | --- | --- |
| `mise run bench-rpc` | 同一ホストの実行ノード 3 台、各 MDBX、etcd 3 メンバー。JSON-RPC 経由で送信し `eth_getBlockReceipts` で照合する。 | 未処理分を残し、リーダーと対応する etcd を停止する。新リーダーの確定、重複拒否、元の MDBX での再起動後のハッシュ一致を確認する。 |
| `mise run bench-raft` | 実行プロセス 1 個と etcd 3 メンバー。Sequencer を直接呼び、5 件ずつ受け付けて毎秒 100 件を処理する。外部 RPC、MDBX、実行層の KYC は測定しない。 | ログ再生後の残高、未処理取引の Revert と受付連鎖、過半数喪失時の確定停止を確認する。 |

[試験用コントラクト](../contracts/bench/TransferBenchmark.sol)で 2 社の VASP と顧客を登録する。1 件は受取側の承認を伴う 1 tJPY の送金で、`LedgerForwarder.execute` から `LedgerToken.transferWithTravelRule` を呼ぶ。署名は事前に作る。Raft の試験では 2 つの代理送信口座を交互に使う。

JSON-RPC 試験では 1 本の HTTP 接続に 5 件ずつ 50 ms 間隔で投入する。各取引の遅延は 10 ms 刻みの予定時刻から測り、バッチをためる時間と HTTP 待ちを含める。署名生成、障害復旧、L1 投稿は含めない。欠落、順序違反、実行失敗、残高不一致、P99 の 2 秒超過、負荷生成の 100 ms 超の遅れは試験失敗とする。

| 同一ホストでの JSON-RPC 測定例 | 結果 |
| --- | ---: |
| 設定レート `targetTps` / 成功件数 `finalized` | 100 TPS / 3,000 件 |
| 全件確認まで `elapsedMs` / 実効 `finalizedTps` | 30,582 ms / 98.10 TPS |
| `p99Ms` / `maxMs` / `over2s` | 1,122 ms / 1,199 ms / 0 件 |
| 最大投入遅延 `maxSendLagMs` / 平均 `meanGasUsed` | 2 ms / 142,925 gas |

実効レートは最終ブロックの確認までの時間で件数を割った値である。30 秒間の投入試験は 100 TPS の持続処理能力を保証しない。

100 件分の公開データの測定例は 42,467 バイト、calldata のガス下限は 1,715,420 gas。同じ規模のブロックを毎秒公開すると約 3.67 GB/日、約 1,482 億 gas/日になる。Ethereum 実網での費用と投稿が追いつくかは未検証である。

## 実行環境と検証範囲

Compose では実行ノード 3 台がホスト、HAProxy、業務 DB を共有する。`test-raft` で起動する Anvil は、Ethereum への投稿と再構築を試すための一時的な L1 である。

開発環境では内部ネットワークとローカルファイルの鍵を信頼する。別ホスト間での障害、相互 TLS、鍵管理、長時間運転、災害復旧は未検証である。etcd の受付記録は別々のキーに残り、リビジョンの圧縮だけでは削除されない。メモリ上の実行状態・索引も増えるため、容量監視と履歴の退避・復元が必要になる。

## 技術スタックと関連資料

実行は Rust、Reth 2.7、REVM、保存は MDBX、合意は etcd。コントラクトは Solidity、Foundry、OpenZeppelin、Safe を使う。業務サービスは TypeScript、Node.js、Hono、viem、PostgreSQL、Drizzle ORM、画面は Next.js と React で構成する。バージョンは [mise.toml](../mise.toml) と [Cargo.lock](../chain/execution/Cargo.lock) を参照。

[業務要件](overview.md) · [関数とテスト](code-deep-dive.md) · [デモの操作](demo.md)
