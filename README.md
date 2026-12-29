# ledgerA

ledgerA は、金融事業者が共通の台帳でステーブルコインを発行・送金するための開発環境です。Ethereum Sepolia を L1 とする **OP Stack DevNet** で、本人確認、VASP 間の送金承認、両替、受付順の監査を試せます。Raft への受付記録と L2 の決済確定は別です。

L1 を使わずに動作を比較する場合は [独立型 Raft 開発ネットワーク](#raft-開発ネットワーク)を使います。2 つの環境はポートを共有するため、同時には起動しません。

## ドキュメント

| 読みたいこと | ガイド |
| --- | --- |
| OP Stack の取引経路、確定段階、再編成、監査の制約 | [OP Stack DevNet](docs/op-stack.md) |
| だれが台帳を運営し、どんな業務を検証するか | [概要と業務要件](docs/overview.md) |
| 連続送金、両替、異通貨送金の順序と確定をどう設計するか | [アーキテクチャ・RPC・性能試験](docs/architecture.md) |
| 誰がガス代を負担し、署名した依頼と実行結果をどう照合するか | [Gateway の構成](docs/gateway.md)・[署名付き依頼の検証](docs/vasp-intent.md) |
| 画面操作やバックグラウンド処理からどの関数が動くか | [コードをたどる](docs/code-deep-dive.md) |
| 発行から着金、監査までを自分で試すには | [デモ手順](docs/demo.md) |

## セットアップ

mise 2026.7.10 以降、Docker、Docker Compose 2.24.4 以降、Docker Buildx、Bash、Git、curl、OpenSSL を用意します。Windows では WSL2 の Ubuntu から実行します。`docker compose version` と `docker buildx version` が通ることを確認してください。

リポジトリのルートで次を実行し、依存パッケージとサブモジュールを取得してコントラクトの ABI を生成します。ツールのバージョンは [mise.toml](mise.toml) に定義しています。

```sh
mise trust
mise install
mise run setup
```

## OP Stack DevNet

### 初回起動

新しい作業ディレクトリと空のチェーン用 Docker ボリュームを使用します。既存の `chain/.deployer`、`chain/runtime`、`deployments`、鍵、DB は流用しません。既存環境を削除せず、必要なら別の Docker コンテキストを用意してください。台帳の残高・履歴を移行する手順ではありません。

1. [.env.example](.env.example) を参考に、`.env` に Sepolia の `L1_RPC_URL` と `L1_BEACON_URL`、開発専用の新しい `LEDGERA_MNEMONIC`、`L2_CHAIN_ID` を設定します。
2. `mise run keys` で鍵を生成し、表示された admin アドレスに Sepolia ETH を用意します。鍵や生成ファイルは共有しないでください。
3. 次の順で実行します。**`fund-l1` と `chain-deploy` は Sepolia に取引を送信します。起動中の Batcher も Sepolia ETH を消費します。**

```sh
mise run chain-image
mise run fund-l1
mise run chain-deploy
mise run chain-up
mise run l2-bootstrap
mise run status
mise run app-up
```

[Web](http://127.0.0.1:13000/) のネットワーク欄で Unsafe、Safe、Finalized を区別して確認できます。`l2-bootstrap` は配備の最終ブロックが Finalized になるまで待ち、正規チェーン上のハッシュを確認してから `chain/runtime/op/deployments.json` を作成します。1 時間以内に確定しない場合や配備中に再編成が起きた場合は、Batcher と `mise run status` を確認し、同じ鍵・作業ディレクトリで `l2-bootstrap` を再実行してください。L2 読み取り RPC は `127.0.0.1:8545`、受付用 RPC は `127.0.0.1:18545` です。

停止は `mise run app-down`、`mise run chain-down` の順です。再開時は `chain-up`、`app-up` のみを実行します。3 台構成の起動手順は [OP Stack DevNet](docs/op-stack.md) を参照してください。

### Sepolia に送信しないテスト

`mise run test-op` は一時的な Anvil と etcd を起動し、テスト用のプロキシで L2 配備、署名付き代理送信、再編成後の再送、確定待ち、受付証のオンチェーン記録を検証します。実際の OP ノードやバッチ投稿は検証しません。

`mise run test-op-reth` は、`mise run chain-image` で作成したフォーク版 op-reth を一時コンテナの開発モードで起動します。テスト用の Genesis とプロキシを使い、KYC による未登録口座の拒否、代理送信、確定ブロックでの事前実行、Deposit の識別、受付ログの照合を検証します。確定高は開発モードで進めるため、L1 への投稿・再導出や HA 切替は対象外です。

## Raft 開発ネットワーク

### 初回起動

共通 Gateway 口座と各 VASP の代理送信依頼の署名鍵を含む新しい Genesis と空の DB が必要です。別の開発ネットワークの鍵、ボリューム、DB は流用せず、新規環境でのみ次の順に実行します。L1 の RPC や ETH は不要です。デモを使う場合は `.env` に `DEMO_MODE=true` を設定します。既存の `.env` があれば該当項目だけ変更してください。

![鍵と初期状態の生成、3台の起動、コントラクトの配備、アプリの起動](docs/figures/raft-startup.drawio.svg)

```sh
mise run raft-init
mise run raft-up
mise run raft-deploy
mise run raft-apps
```

| タスク | 作成するものと注意点 |
| --- | --- |
| `raft-init` | `chain/runtime/raft/` に `genesis.json`、受付署名鍵 `receipt.key`、開発用の鍵と認証情報 `roles.env` を生成します。既存の環境には実行しません。生成物を Git に追加しないでください。 |
| `raft-up` | [Compose 構成](docker-compose.raft.yml)に従い、etcd 3 メンバー、実行ノード 3 台、HAProxy を起動します。初回は Rust のビルドに時間がかかります。 |
| `raft-deploy` | 管理者の nonce から配備先を決めるため、ほかの取引を送る前に実行します。事業者・通貨・交換条件の登録簿、代理送信、JPYLA・USDLA、Mock USDC、両替、Safe を設定して `deployments.json` を保存します。 |
| `raft-apps` | PostgreSQL、Gateway、VASP A・B、コンソーシアム、Indexer、監査サービス、Web を起動します。`DEMO_MODE=true` のときだけ `demo-tools` も起動します。自動で通貨を発行することはありません。 |

Docker のネットワークが重複する場合は `RAFT_CONSENSUS_SUBNET`、`RAFT_RPC_SUBNET`、`RAFT_APP_SUBNET` に空いている CIDR を指定します。起動時のシェルで設定し、各タスクで同じ値を使ってください。

### 起動の確認

```sh
mise exec -- cast chain-id --rpc-url http://127.0.0.1:18545
curl -fsS http://127.0.0.1:18545/leader
curl -fsS http://127.0.0.1:13000/api/indexer/v1/status
```

チェーン ID は `202611` です。`/leader` が HTTP 200 を返し、Indexer の `finalizedBlock` が進むことを確認します。[Web](http://127.0.0.1:13000/) を開き、[デモ手順](docs/demo.md)に進みます。デモ有効時は [発行体（信託）](http://127.0.0.1:13000/issuer) で総供給量、VASP 別の累計発行額と自己勘定残高、発行履歴を確認できます。

### 更新・停止・再起動

- Web やサービスの変更を反映するときは `mise run raft-apps` を再実行します。デモを無効にする場合は `.env` を `DEMO_MODE=false` にしてから実行します。
- コントラクトのインターフェースを変えた場合は `mise run generate-abis` で ABI を更新します。これは配備済みのコントラクトを変更しません。異なる実装を試すときは別の新規環境を使います。
- `mise run raft-down` で停止します。Docker ボリュームは残ります。再開するときは `mise run raft-up`、`mise run raft-apps` の順に実行します。初期化や再配備は不要です。

### Web 画面を LAN から開く

既定では Web と JSON-RPC はループバックでのみ待ち受けます。Web から管理 API やデモの発行操作も使えるため、信頼できる閉じた開発ネットワークでのみ公開してください。

`raft-init` の後、`chain/runtime/raft/lan.env` にホストの LAN 側 IP アドレスを指定します。たとえば次の 1 行を保存します。

```dotenv
RAFT_WEB_LAN_IP=192.168.100.30
```

`mise run raft-apps` は [LAN 用の追加設定](docker-compose.raft.lan.yml)を読み込み、[Web](http://192.168.100.30:13000/) と [発行体画面](http://192.168.100.30:13000/issuer) を同じ LAN から開けるようにします。`127.0.0.1:13000` も引き続き使えます。JSON-RPC の `18545` 番は LAN に公開しません。LAN 公開をやめるには `lan.env` を外して `mise run raft-apps` を再実行します。

### 監視とバックアップ

`GET /health` の確定高と処理待ち件数、`GET /v1/status` の受付通番と処理済み通番を監視します。リーダー不在時はプロキシが一時的に HTTP 503 を返すことがあります。送信の応答が途切れたら、再送前に[取引ハッシュで受付と確定を照会](docs/code-deep-dive.md#取引がどの段階にあるかを調べる)します。

1. `etcd1` の稼働中に `mise run raft-backup` を実行します。出力先は `chain/runtime/raft/snapshot.*` です。`journal.db`、`etcdutl snapshot status` の結果、初期設定と配備情報が入ります。
2. 出力先で `sha256sum -c SHA256SUMS` を実行し、受付記録と生取引を含むバックアップを安全な別ストレージに移します。`receipt.key`、`roles.env`、PostgreSQL は含まれません。別途保護してください。
3. 復元先は隔離し、既知の確定高・ブロックハッシュと照合します。古いスナップショットだけで受付を再開すると取得後の確定記録を失います。異なる環境の Genesis、鍵、etcd、MDBX、業務 DB を混在させないでください。完全な災害復旧は未検証です。

## テスト

```sh
mise run lint
mise run test
mise run test-contracts
mise run test-integration
```

DB の結合テストには、テストごとに空の PostgreSQL データベースを用意します。`TEST_VASP_DATABASE_URL`、`TEST_VASP_TRANSFERS_DATABASE_URL`、`TEST_INDEXER_DATABASE_URL`、`TEST_AUDITOR_DATABASE_URL`、`TEST_GATEWAY_DATABASE_URL`、`TEST_DEMO_DATABASE_URL` にそれぞれ別の接続先を指定してください。未設定の DB テストはスキップされます。

| コマンド | 対象と影響 |
| --- | --- |
| `mise run test-raft` | 一時環境で代理送信・監査・履歴照会・FIFO・除外・復元・一時的な L1（Anvil）への公開と再構築を確認します。 |
| `mise run bench-rpc` / `mise run bench-raft` | 一時環境で [100 TPS の性能試験](docs/architecture.md#100-tps-の性能試験)を行います。順に実行してください。 |
| `mise run e2e-raft` | 専用の Compose プロジェクトで両 VASP への発行、顧客への入金、送金承認、着金、監査、開示、デモ無効時のアクセス制限を検査します。終了時に試験用のコンテナ、ボリューム、鍵を削除します。 |

E2E は Web と RPC にループバックの空きポートを使います。試験用ネットワークが重複する場合は `E2E_CONSENSUS_SUBNET`、`E2E_RPC_SUBNET`、`E2E_APP_SUBNET` を指定してください。

ホストで Rust をビルドする `raft-build`、`test-raft`、Raft の性能試験には C コンパイラ、リンカ、libclang が必要です。mise のタスクでは Rust 1.98.1、etcd 3.6.15 を使います。
