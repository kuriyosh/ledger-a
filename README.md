# ledgerA

ledgerA は、金融事業者が共通の台帳でステーブルコインを発行・送金するための開発環境です。ローカルとテストネットのどちらでも、OP Stack で本人確認、VASP 間の送金承認、両替、受付順の監査を試せます。受付と L2 の決済確定は別です。

| 用途 | L1 | 起動 | 停止 |
| --- | --- | --- | --- |
| [ローカル開発](#ローカル開発) | ローカルの Geth と Lodestar | `mise run local-up` | `mise run local-down` |
| [テストネット](#テストネット) | Ethereum Sepolia | 初回配備後に `mise run testnet-up` | `mise run testnet-down` |

各環境はポートを共有します。切り替える前に使用中の環境を停止してください。OP Stack の起動時には、別環境のコンテナが動いていないか、L1・L2 の設定と Batcher の鍵が配備情報に一致するかを確認します。受付サービスは 1 台で動作し、署名付き受付証と代理送信依頼の監査ログを PostgreSQL に保存します。両環境とも Sequencer を信頼し、L2 の正規ブロックで実行成功を確認した時点で決済を確定します。L1 の確定を待たないため、[再編成による不整合のリスク](docs/op-stack.md#取り込みと確定)があります。

## ドキュメント

| 読みたいこと | ガイド |
| --- | --- |
| OP Stack の取引経路、確定段階、再編成、監査の制約 | [OP Stack DevNet](docs/op-stack.md) |
| だれが台帳を運営し、どんな業務を検証するか | [概要と業務要件](docs/overview.md) |
| 連続送金、両替、異通貨送金の順序と確定をどう設計するか | [アーキテクチャ・RPC](docs/architecture.md) |
| 誰がガス代を負担し、署名した依頼と実行結果をどう照合するか | [Gateway の構成](docs/gateway.md)・[署名付き依頼の検証](docs/vasp-intent.md)・[送金の確定と監査](docs/transfer-guide.md) |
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

### ローカル開発

セットアップ後、初回は `mise run chain-image` でカスタム op-reth をビルドします。Sepolia の RPC、ETH、ニーモニックは不要です。

```sh
DEMO_MODE=true mise run local-up
mise run local-status
```

`local-up` は専用の L1 と L2 を起動し、コントラクトの配備が Finalized になってからアプリを起動します。初回は数分以上かかります。[Web](http://127.0.0.1:13000/) に `OP Stack · Local` と表示されます。発行体画面が不要なら `DEMO_MODE=true` を省きます。`.env` に設定している場合は `DEMO_MODE=false` で上書きできます。

- `mise run test-local` は起動中の環境で、新しい L2 ブロックが L1 経由で確定し、Indexer に反映されるまで最大 5 分待ちます。
- 停止には `mise run local-down` を使います。投稿済みの最終バッチが L1 で確定するのを待ってから、バリデータを止めて Beacon の状態を保存します。停止には数分かかることがあります。再開は同じ `local-up` コマンドです。確定待ちがタイムアウトしたら、L1 の進行を確認して `local-down` を再実行してください。Docker の強制終了などで Beacon の保存状態が Geth と一致しない場合、誤った状態での再開を防ぐために起動を中断します。
- 鍵と配備情報は `chain/runtime/local/`、チェーンと業務 DB は専用の Docker ボリュームに保存します。片方だけを削除したり、別環境のファイルをコピーしたりしないでください。

### テストネット

#### 初回起動

新たにテストネットを配備する場合は、別の Sepolia 配備で使った `chain/.deployer`、`chain/runtime`、`deployments`、鍵、DB、Docker ボリュームを流用しないでください。ローカル開発用の `chain/runtime/local/` と専用ボリュームはそのまま残せます。既存環境を削除せず、必要なら別の Docker コンテキストを用意してください。台帳の残高・履歴を移行する手順ではありません。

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

単一 Sequencer の停止は `mise run testnet-down`、再開は `mise run testnet-up` です。再開時も Batcher が Sepolia ETH を消費します。3 台構成の起動手順は [OP Stack DevNet](docs/op-stack.md) を参照してください。

### Sepolia に送信しないテスト

`mise run test-op` はAnvil と一時的な PostgreSQL コンテナを起動し、テスト用のプロキシで L2 配備、署名付き代理送信、受付サービス再起動時の復元、再編成後の再送、確定待ち、受付証のオンチェーン記録を検証します。実際の OP ノードやバッチ投稿は検証しません。

`mise run test-op-reth` は、`mise run chain-image` で作成したフォーク版 op-reth を一時コンテナの開発モードで起動します。テスト用の Genesis とプロキシを使い、KYC による未登録口座の拒否、代理送信、確定ブロックでの事前実行、Deposit の識別、受付ログの照合を検証します。確定高は開発モードで進めるため、L1 への投稿・再導出や HA 切替は対象外です。

## テスト

`pnpm knip` で未使用の依存パッケージ、ファイル、エクスポートを確認できます。

```sh
mise run lint
mise run test
mise run test-contracts
mise run test-integration
```

DB の結合テストには、テストごとに空の PostgreSQL データベースを用意します。`TEST_VASP_DATABASE_URL`、`TEST_VASP_TRANSFERS_DATABASE_URL`、`TEST_INDEXER_DATABASE_URL`、`TEST_AUDITOR_DATABASE_URL`、`TEST_GATEWAY_DATABASE_URL`、`TEST_DEMO_DATABASE_URL` にそれぞれ別の接続先を指定してください。未設定の DB テストはスキップされます。

### ローカルでの業務 E2E

`mise run e2e-local` は `DEMO_MODE=true mise run local-up` で起動済みの、発行履歴のないテスト専用環境で実行します。顧客登録、発行、振替、送金、両替、監査、開示の操作を行います。監査の検証には L1 の確定を待ちます。**テストデータは実行後も残ります。** 既存のデモ環境や共有環境では実行しないでください。
