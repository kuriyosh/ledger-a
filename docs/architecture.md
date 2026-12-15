# アーキテクチャ

## はじめに

この文書では、取引の送信・読み取り経路を図で示す。各サービスとコントラクトの役割、検査する条件、データの保管先を説明する。受付順を監査できる範囲と、Sequencer の障害に対応する構成も扱う。

## 全体構成

ledgerA の台帳は、Ethereum Sepolia を L1 とする OP Stack の L2 である。VASP が顧客から依頼を受け、Gateway が取引を Sequencer へ送る。L2 が実行結果を記録し、Indexer がその履歴を取り込む。

### 取引の送信

![VASP とコンソーシアムから Gateway、L2 へ取引を送る経路。デモでは L2 への直接送信と L1 Deposit も試す](figures/architecture-writes.drawio.svg)

- 顧客は Web 画面で VASP に送金や交換を依頼する。VASP は預かっている顧客鍵でメタトランザクションに署名し、Gateway に渡す。
- Gateway は VASP ごとの代理送信アカウントで L2 取引を作る。ガス代はこのアカウントが払う。VASP の管理者操作やコンソーシアムの承認など、運営側が署名した L2 取引も同じ受付を通る。
- Gateway は受付通番を振り、署名付き受付証（Receipt）を保存する。受付済みの L2 取引を通番順に Sequencer へ転送する。
- 発行体によるデモ用の発行は `demo-tools` が署名する。VASP の自己勘定から顧客への振替も `demo-tools` が組み立て、Gateway を通す。
- 検証用の `demo-tools` には、L2 へ直接送信する経路もある。L1 の `OptimismPortal` に送った Deposit は、L1 から L2 ブロックへ取り込まれる。

### ブロックの生成と読み取り

![op-node が Engine API で op-reth を制御し、op-batcher が Sepolia にバッチを投稿する。Indexer と監査ツールは読み取り用 RPC を使う](figures/architecture-reads.drawio.svg)

| 構成要素 | 役割 |
|---|---|
| `op-node` | L1 のデータから L2 を導出する。Sequencer として動くときは、Engine API で `op-reth` を制御して L2 ブロックを作る |
| 改造版 `op-reth` | L2 の実行クライアント。取引プールと状態遷移に、登録状態に応じた送信者の検査を加える |
| `op-batcher` | L2 の取引データをまとめ、Sepolia にバッチとして投稿する |
| `rpc-proxy` | L2 の実行 RPC とロールアップ RPC を読み取り専用で中継する |
| Indexer | L2 のブロックとイベントを取り込み、取引・登録状態の履歴やブロック時点の残高を検索できるようにする |
| 監査ツール（`auditor`） | Gateway の受付ログを L2 の取引・状態と照合する。アドレス追跡には Indexer の API を使う |

VASP、コンソーシアム、Indexer などは `rpc-proxy` から L2 を読む。アプリ側で `op-reth` に取引を直接送れるのは、Gateway と検証用の `demo-tools` に絞る。

## 業務サービスとコントラクト

| 構成要素 | 役割 |
|---|---|
| VASP A・B | 顧客の本人確認、鍵の保管、送金・交換の受付、トラベルルール電文の交換、AML アラートの検知を担当する。VASP B は交換レートも提示する |
| コンソーシアム | 遮断などの申請を受け付け、構成員の承認と実行を仲介する。`ConsortiumSafe` は 3 者のうち 2 者の承認を求める |
| Web・`demo-tools` | 顧客、VASP、発行体、運営、監査者の操作画面を提供する。デモ用の発行・振替や検証操作は `demo-tools` が担う |
| `KycRegistry` | アドレスの所属 VASP、種別、状態、有効期限を管理する。実行層とコントラクトが同じ登録状態を参照する |
| `LedgerToken`・`TravelRuleCompliance` | L2 で発行する tJPY・tUSD と、移転時の規則を実装する。VASP をまたぐ顧客間送金では、受取 VASP が署名した承認を検証する |
| `LedgerForwarder` | メタトランザクションの署名者を検査し、呼び出し先に顧客のアドレスを渡す |
| `AtomicSwap` | 署名付き見積もりを検証し、tJPY と tUSD を同じ取引で交換する |
| `ReceiptLog` | Gateway が投稿する受付ログのハッシュと通番の範囲を L2 に記録する |

## 取引を検査する箇所

![Gateway と取引プールでの早期拒否、状態遷移での取引送信者の検査、代理署名者と資産移転の検査](figures/validation-layers.drawio.svg)

Gateway と取引プールは、不適格な取引を取り込み前に拒否する。改造版の実行層は、L2 ブロックを実行するときにも取引の送信者を検査する。この規則は L1 から取り込む Deposit にも適用する。同じ実行規則を持つ検証ノードは、L1 のバッチからブロックを導出して検査を再現できる。

代理送信では、実行層が見る送信者は代理送信アカウントになる。`LedgerForwarder` が元の署名者の発信資格を検査する。資産の移転時は `LedgerToken` が送り手と受け手の保有資格、凍結、トラベルルールの承認を検査する。

## データの保管先と閲覧権限

![アドレスと残高を L2 に記録し、個人情報と秘密鍵を VASP が保管する。受付ログは Gateway、検索用データは Indexer が持つ](figures/data-boundaries.drawio.svg)

- L2 には、アドレスと所属 VASP、登録状態、残高、移転、承認に対応する参照 ID が残る。受付ログの範囲と末尾のハッシュも L2 に残る。
- 氏名・住所などの顧客情報と暗号化した顧客鍵は、VASP が保管する。トラベルルール電文は送付・受取 VASP が保管する。監査者が顧客情報を確認するには、VASP に開示を請求し、承認を受ける。
- Gateway は受付通番・時刻・取引ハッシュ・署名を含む受付ログを API で公開する。Indexer の DB は L2 の履歴を検索するための写しとして使う。

## 受付順と監査

![各受付証を直前のハッシュとつなぎ、一定範囲の末尾を ReceiptLog に記録する](figures/receipt-hash-chain.drawio.svg)

- 受付順の基準は Gateway が付けた通番。Gateway が順に 1 件ずつ転送し、優先手数料を既定で 1 wei に揃える。nonce・手数料・残高も事前に確認し、プールに入った取引をすぐ実行できる条件を揃える。
- 取り込み順は実行層の取引プールとブロック構築に依存する。ブロックのガス上限で先の取引が飛ばされると、通番と取り込み位置が逆転する場合がある。
- 監査ツールは、受付証の署名、ハッシュ連鎖、L2 のコミットを照合する。通番をブロック番号とブロック内の位置に照らし、順序の逆転、理由を確認できない未取り込み、受付証がない取り込みを報告する。L1 Deposit は受付順の検査対象外。
- Gateway が受付証を発行せずに破棄し、L2 に記録も残らない取引は検出できない。受付証を受け取った後の取り扱いを監査する仕組みである。

## Sequencer の冗長化

![HA 構成では 3 組の op-conductor が Raft でリーダーを選び、Gateway と op-batcher が追従する](figures/ha-topology.drawio.svg)

HA 構成では、同じ運営者が 3 組の Sequencer を動かす。`op-conductor` が Raft でリーダーを 1 組選び、その `op-node` がブロックを作る。切替時、Gateway は新しいリーダーを確認し、受付済みで未取り込みの取引を通番順に再送する。Gateway 自体は単一のため、停止中は新規取引を受け付けられない。

## 実行環境と検証範囲

| 実行環境 | 構成 | 確認できること |
|---|---|---|
| Anvil（`anvil`） | ローカルの Anvil 1 台 | 業務サービス、Gateway、コントラクト。実行層の改造、L1 Deposit、L1 に基づく確定段階は対象外 |
| Sepolia DevNet（`devnet`） | Sepolia 上の OP Stack。Sequencer 1 組 | 改造版の実行層、L1 Deposit、バッチの投稿と再導出 |
| HA（`devnet-ha`） | Sepolia 上の OP Stack。Sequencer 3 組 | DevNet の確認項目に加え、リーダーの切替と Gateway の再送 |

DevNet では、L1 からの Deposit の取り込み、L1 へのバッチ投稿、そのデータからの L2 ブロックの再導出を検証する。L1 への出金や Fault Proof は扱わない。

## 技術スタック

| 領域 | 採用技術 |
|---|---|
| チェーン | OP Stack、改造版 op-reth（Rust） |
| コントラクト | Solidity、Foundry、OpenZeppelin、Safe |
| バックエンドと画面 | TypeScript、Node.js、Hono、viem、Next.js、React |
| データベース | PostgreSQL、Drizzle ORM |
| 起動とツール管理 | Docker Compose、mise |

ツールとイメージのバージョンは mise の設定に、各サービスの依存関係はそのパッケージの設定に定義する。 [mise.toml](../mise.toml)

## 関連資料

- プロジェクトの目的と業務要件は [概要](overview.md) を参照。
- 関数の呼び出し順とテストは [コード案内](code-deep-dive.md) を参照。
- 環境の起動と各画面の操作は [README](../README.md) と [デモ手順](demo.md) を参照。
