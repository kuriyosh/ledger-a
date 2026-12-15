# ledgerA

ledgerA は、既存金融の業務に Ethereum L2 を組み込むための DevNet です。ステーブルコインの発行・交換・送金、利用資格の検査、受付順の監査をデモで確認できます。

![デモの7場面。口座開設、交換、送金、規則の検査、遮断、監査、Sequencer の切替](docs/figures/demo-scenes.drawio.svg)

## ドキュメント

| ファイル | 内容 |
| --- | --- |
| [overview.md](docs/overview.md) | プロジェクトの目的、前提、業務要件 |
| [architecture.md](docs/architecture.md) | システムの構成、取引経路、実行モード |
| [code-deep-dive.md](docs/code-deep-dive.md) | 機能ごとのコードの入口と対応テスト |
| [demo.md](docs/demo.md) | 画面での操作手順、確認点、再演 |

## セットアップ

mise 2026.7.10 以降、Docker、Docker Compose 2.24.4 以降、Docker Buildx、Bash、Git、curl、OpenSSL を用意します。Windows では WSL2 の Ubuntu から実行します。Ubuntu 上で `docker compose version` と `docker buildx version` が通ることを確認してください。

リポジトリのルートで実行します。Node.js、pnpm、Foundry などのバージョンは [mise.toml](mise.toml) に定義しています。

```sh
mise trust
mise install
mise run setup
```

## ローカルデモ（Anvil）

```sh
DEMO_MODE=true mise run anvil-up
DEMO_MODE=true APP_MODE=anvil mise run demo-seed
```

[http://localhost:3000](http://localhost:3000) を開き、[デモ手順](docs/demo.md) に沿って操作します。実行層の KYC 検査と L1 Deposit には Sepolia DevNet が必要です。Sequencer の切替には HA 構成を使います。

アプリの変更を反映するときは `DEMO_MODE=true APP_MODE=anvil mise run app-up` を実行します。停止は `DEMO_MODE=true mise run anvil-down` です。

### Anvil の初期化

デプロイ済みのコントラクトを作り直す場合は、次の手順で Anvil とアプリを初期化します。ローカルの取引履歴と PostgreSQL のデータが消えます。

```sh
DEMO_MODE=true mise exec -- bash chain/scripts/app-compose.sh anvil down --volumes
mise exec -- bash chain/scripts/compose.sh anvil down --volumes
rm -f deployments/anvil.json
DEMO_MODE=true mise run anvil-up
```

## Sepolia DevNet

### 初回起動

![設定、Sepolia ETH の準備、チェーンとアプリの起動](docs/figures/devnet-startup.drawio.svg)

[.env.example](.env.example) をもとに `.env` を作ります。Sepolia の実行 RPC（`L1_RPC_URL`）と Beacon API（`L1_BEACON_URL`）を設定します。新しく生成した `LEDGERA_MNEMONIC`、`POSTGRES_PASSWORD`、`DEMO_MODE=true` も設定します。

`mise run keys` が表示する admin アドレスに Sepolia ETH を入れます。初回の目安は 3 ETH です。入金を確認してから、次を順に実行します。`fund-l1` と `chain-deploy` は Sepolia に取引を送ります。

```sh
mise run fund-l1
mise run chain-image
mise run chain-deploy
mise run chain-up
mise run l2-bootstrap
APP_MODE=devnet mise run app-up
APP_MODE=devnet mise run demo-seed
```

[http://localhost:3000](http://localhost:3000) を開きます。チェーンの稼働状況とブロック高は `mise run status` で確認できます。

### 再起動と停止

- 初期化済みの環境は、`mise run chain-up`、`APP_MODE=devnet mise run app-up` の順に起動します。
- アプリを変更したときは `APP_MODE=devnet mise run app-up` を実行します。
- 停止は `APP_MODE=devnet mise run app-down`、`mise run chain-down` の順です。通常の停止ではチェーンと PostgreSQL のデータが残ります。モードの切替前に稼働中の環境を停止してください。
- コントラクトのインターフェースを変更した場合は、アプリをビルドする前に `mise run generate-abis` を実行します。新しいデモ回を作る手順は [デモ手順](docs/demo.md) を参照してください。

### Sequencer の冗長化（HA）

新しい DevNet で、初回起動の `chain-deploy` まで済ませます。次の手順で Sequencer 3 台とアプリを起動します。

```sh
mise run ha-up
mise run l2-bootstrap-ha
APP_MODE=devnet-ha mise run app-up
APP_MODE=devnet-ha mise run demo-seed
```

初期化済みの HA 構成は `ha-up` と `APP_MODE=devnet-ha mise run app-up` で再起動できます。停止は `APP_MODE=devnet-ha mise run app-down`、`mise run ha-down` の順です。切替の確認は [デモ手順](docs/demo.md) を参照してください。

## Web 画面を LAN から開く

既定の Web 待受は `127.0.0.1:3000` です。LAN から開く場合は、リポジトリのルートに次の `compose.lan.yml` を作ります。待受アドレスとポートは使う環境に合わせます。デモ用の閉じたネットワークで使ってください。

```yaml
services:
  web:
    ports: !override
      - "192.168.100.30:18374:3000"
```

ブラウザで開く URL と同じオリジンを指定します。次は Anvil の例です。

```sh
export LEDGERA_APP_COMPOSE_OVERLAY="$PWD/compose.lan.yml"
export WEB_ALLOWED_ORIGIN=http://192.168.100.30:18374
DEMO_MODE=true APP_MODE=anvil mise run app-up
```

DevNet では `APP_MODE=devnet`、HA では `APP_MODE=devnet-ha` を使います。停止時も同じ追加ファイルとモードを指定します。

## テスト

```sh
mise run lint
mise run test
mise run test-contracts
mise run test-integration
```

結合テストは Docker を使います。DB を使うテストを実行する場合は、対象のテストに空の PostgreSQL データベースの接続 URL を設定します。設定名は [サービスのテスト](services) にある `TEST_*_DATABASE_URL` を参照してください。未設定の DB テストはスキップされます。

起動済みのデモ環境に合わせて、次のいずれかを実行します。E2E は新しいデモ回を作り、API 経由で各場面と個人情報の保存先を確認します。

| 環境 | コマンド |
| --- | --- |
| Anvil | `APP_MODE=anvil mise run e2e` |
| Sepolia DevNet | `APP_MODE=devnet mise run e2e` |
| HA | `APP_MODE=devnet-ha mise run e2e` |
