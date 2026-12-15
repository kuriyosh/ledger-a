# Raft 開発ネットワーク

ledgerA は信頼された運営者が管理する許可型 EVM チェーン。Ethereum はデータ公開先であり、ledgerA の合意には参加しない。Ethereum の停止や再編成で確定済みの取引は巻き戻さない。運営者による改ざんや署名鍵の漏えいには耐えない。

## 起動と送金

Docker Compose、mise、pnpm のセットアップとコントラクトのサブモジュールが必要。リポジトリのルートで実行する。

```sh
mise run raft-init    # 新規ネットワークで一度だけ実行
mise run raft-up
mise run raft-deploy
mise run raft-apps
curl -fsS http://127.0.0.1:13000/api/indexer/v1/status
mise run e2e-raft
mise run raft-down
```

- `raft-init` は `chain/runtime/raft/` に `genesis.json`、受付署名鍵 `receipt.key`、開発用の鍵と認証情報 `roles.env` を生成する。既存ディレクトリへの再生成は拒否する。Git に追加しない。
- `raft-up` は `docker-compose.raft.yml` で etcd 3 メンバー、実行ノード 3 台、リーダーへ接続する HAProxy を起動する。JSON-RPC は `http://127.0.0.1:18545`。`cast chain-id --rpc-url http://127.0.0.1:18545` の期待値は `202611`。Docker のサブネットは `RAFT_CONSENSUS_SUBNET`、`RAFT_RPC_SUBNET`、`RAFT_APP_SUBNET` で変更できる。
- `raft-deploy` は管理者の nonce からコントラクトのアドレスを決める。新規環境では他の取引を送信する前に実行する。KYC、Forwarder、Travel Rule、tJPY、tUSD、AtomicSwap、2-of-3 Safe を設定し、`deployments.json` を生成する。`receiptLog` は互換性のためゼロアドレス。受付上限のハッシュはブロックヘッダーで確認する。
- `raft-apps` は PostgreSQL、VASP A/B、Consortium、Indexer、Auditor、Web を起動する。Gateway と OP Stack は使わない。各 VASP が専用鍵で代理送信する。Web は `http://127.0.0.1:13000`。マーケットメイカー、L1 Deposit、Gateway の順序入れ替えは利用できない。
- `e2e-raft` は Web API から架空の顧客を 2 人登録して KYC を承認し、発行者鍵で 1 tJPY を発行する。VASP 間送金、トラベルルール承認、入金残高、Indexer の確定高、Auditor の違反件数を確認する。実行ごとに顧客と取引が増える。
- `raft-down` はボリュームを残す。再開には `raft-up` と `raft-apps` を使う。`genesis.json`、鍵、デプロイ結果、etcd、MDBX、PostgreSQL のデータを別のネットワークと混在させない。

### 発行体（信託）のデモ

`.env` に `DEMO_MODE=true` を設定し、`mise run raft-apps` を実行する。デモ用の発行サービスが起動し、[発行体（信託）](http://127.0.0.1:13000/issuer) で tJPY の総供給量、両 VASP の自己勘定残高、発行履歴を確認できる。発行と顧客への入金は各 VASP の管理画面で操作する。未登録の自己勘定は初回発行時に各 VASP の管理者が登録する。起動だけでは発行しない。

デモを無効にするには `DEMO_MODE=false` で `mise run raft-apps` を再実行する。LAN 公開中は接続できる人がデモの発行操作も行えるため、開発用ネットワークでのみ使用する。

### LAN から Web を開く

管理 API も利用できるため、信頼できる閉じた LAN でのみ有効にする。`raft-init` の後、ホストの LAN 側 IP アドレスを指定して Web を起動する。

```sh
printf 'RAFT_WEB_LAN_IP=192.168.100.30\n' > chain/runtime/raft/lan.env
mise run raft-apps
```

同じ LAN のブラウザで `http://192.168.100.30:13000/` を開く。ローカルの `127.0.0.1:13000` も引き続き使える。JSON-RPC はループバック限定。LAN 公開を止めるには `chain/runtime/raft/lan.env` を削除して `mise run raft-apps` を再実行する。

## 受付と確定

1. Sequencer は署名、送信口座、chain ID、nonce、ガス上限、未処理分を含む資金、KYC を検査する。受付時に参照するのは確定状態。通番と前の受付ハッシュを付けて署名し、etcd への条件付き書き込みが成功してから応答する。署名方式は `packages/shared/src/receipt.ts`。EIP-712 の名前は `ledgerA Gateway`、バージョンは `1`、`verifyingContract` は Genesis の `receiptSigner`。
2. リーダーは毎秒、先頭から最大 200 件を選ぶ。宣言ガスの合計が 6,000 万を超える直前で区切り、後続を追い越させない。Reth の `EthEvmConfig` と REVM で直列実行する。KYC 有効化後は各取引の直前に `RegistryLayout` の送信者と VASP の状態、有効期限を検査する。
3. Revert は失敗レシートを残す。無効な取引はブロックの取引列から除き、理由を受付ログから参照できる。どちらも受付の連鎖を進める。`extraData` は処理した末尾の `entryHash`。空ブロックでは前回の値を引き継ぐ。
4. ブロックハッシュ、実行結果のダイジェスト、時刻、処理済み通番を Raft にコミットする。ローカルの MDBX に取引・レシート・ヘッダーを保存し、状態を反映して確定結果を返す。100 ブロックごとの状態スナップショットと後続ブロックから再開し、Raft ログと照合する。過去状態の読み出しでも同じスナップショットを使う。
5. etcd が 3 台中 2 台以上で合意できないと新規受付も確定もできない。書き込みはリーダーのリースと次のログ番号を同時に検査する。応答不明の場合は書き直さずプロセスを停止し、再起動時に再生する。待機ノードは昇格時に線形化可能な読み取りで同期する。障害時は受付済みでも確定まで 2 秒を超えうる。

## API

`POST /` と `POST /rpc` が JSON-RPC を受け付ける。署名済み取引は EIP-1559 型のみ。ブロックタグ `latest`、`safe`、`finalized` は同じ確定高を返す。`pending` の nonce は受付済みの取引を含む。未確定の EVM 状態は公開しない。

- 送信・検索: `eth_sendRawTransaction`、`eth_getTransactionByHash`、`eth_getTransactionReceipt`、`eth_getBlockReceipts`、`eth_getBlockByNumber`、`eth_getBlockByHash`、`eth_getLogs`。
- 状態: `eth_getBalance`、`eth_getCode`、`eth_getStorageAt`、`eth_getTransactionCount`、`eth_call`、`eth_estimateGas`。過去の高さとブロックハッシュに対応する。全 Ethereum RPC、トレース、WebSocket への対応はない。
- 受付証明: `ledgera_sendRawTransaction(raw)`、`ledgera_getReceipt(txHash)`、`ledgera_waitForFinality(txHash, timeoutMs)`。待機時間の上限は 30 秒。時間切れは `null`、除外は `excluded`、確定は Ethereum 形式のレシートを返す。
- 監査: `GET /v1/log/head`、`GET /v1/log?fromSeq=1&limit=1000`、`GET /v1/receipts/{hash}`、`ledgera_getReceiptCommitments(blockTag, limit)`、`ledgera_getBatch(hexHeight)`。`GET /health` はローカルの高さと未処理数、`GET /leader` はリーダーだけが HTTP 200 を返す。

## Ethereum への公開と検証

`chain/execution/publication.ts` は確定高ごとのヘッダー、受付記録、署名済み生取引、確定記録を JSON にまとめ、DEFLATE で圧縮する。フレームは `LGA1`、高さ 8 バイト、分割番号と分割数各 2 バイト、圧縮データの Keccak-256、最大 96,000 バイトの本文。整数はビッグエンディアン。専用 EOA から自身への取引の calldata に載せる。

- 通常の起動では外部送信しない。取引の入力に含まれる情報は公開される。個人情報や秘密情報を含む取引を投稿してはならない。自動検出・匿名化はない。
- `node chain/execution/publication.ts verify` は `L1_URL`、`L1_START_BLOCK`、`PUBLISHER_ADDRESS`、`GENESIS_FILE` を使う。`mise run raft-build` でビルドした実行バイナリと信頼できる Genesis が必要。秘密鍵や etcd に依存せず受付署名、取引、全ヘッダーと状態ルートを照合する。外部で得た最新の確定ハッシュと比較しない限り、末尾の未投稿は判別できない。
- `publish` は別途 `L1_CHAIN_ID`、`PUBLISHER_KEY_FILE`、`L2_URL`、`ALLOW_PUBLIC_CALLDATA=yes` が必要。ガス代が発生する。1 回の起動で最大 `MAX_FRAMES` 件、既定は 1 件。専用 EOA を複数プロセスで共用しない。毎回 L1 を指定高から再走査し、再編成で消えた部分から再投稿する。L2 の確定処理は投稿を待たない。

## バックアップと監視

`mise run raft-backup` は稼働中の `etcd1` から `chain/runtime/raft/snapshot.*` にスナップショットを取得し、`etcdutl snapshot status` の結果、設定、SHA-256 チェックサムを保存する。出力先で `sha256sum -c SHA256SUMS` を実行してから、安全な別ストレージに移す。受付ログと生取引は機密データとして扱う。署名鍵、`roles.env`、PostgreSQL は含まないため別途保護する。MDBX は Raft ログの再実行で復元できる。古いスナップショットだけを使って書き込みを再開すると、バックアップ後に確定した取引を失う。復元先は隔離し、確定高とハッシュを照合するまで送信を許可しない。

`GET /health` で各ノードの確定高と処理待ち件数、`GET /v1/status` で受付通番と処理済み通番を取得できる。リーダー不在、確定高の停止、処理待ちの増加、etcd の空き容量を監視する。

## 運用上の制限

開発専用。etcd と内部 RPC は信頼された Docker ネットワークを前提とし、鍵はローカルファイルにある。独立した障害ドメイン、相互 TLS、鍵管理、長時間運転、災害復旧は未検証。MDBX のスナップショットはバックアップではない。etcd は全受付ログを保持し、履歴の自動圧縮だけでは容量を回収できない。メモリ上の索引と実行状態も増え続けるため、連続運用には履歴の退避と復元、容量監視が必要。

`mise run test-raft` は一時環境でコントラクト、署名付き代理送信、Indexer、Auditor、Anvil への公開と再投稿、改ざん拒否、FIFO、除外、スナップショット復元を検証する。性能と障害試験は [100 TPS の性能試験](11-throughput.md) を参照。
