#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."

runtime=chain/runtime/local
chain() { bash chain/scripts/compose.sh local "$@"; }
app() { APP_MODE=local bash chain/scripts/op-app.sh "$@"; }
geth() { chain exec -T l1-geth geth attach --exec "$1" /data/geth.ipc; }
checkpoint() { chain exec -T -e LODESTAR_PRESET=minimal l1-beacon node packages/cli/ledger-checkpoint.mjs "$1"; }
wait_for_l1() {
  local deadline=$((SECONDS + 240))
  until [[ $(geth "$1") == true ]]; do
    if (( SECONDS >= deadline )); then
      echo 'Local L1 stalled. Check bash chain/scripts/compose.sh local logs l1-beacon l1-validator l1-geth' >&2
      return 1
    fi
    sleep 4
  done
}

if [[ ${1:-} == up || ${1:-} == down ]]; then
  mkdir -p chain/runtime
  lock=chain/runtime/local-operation.lock
  mkdir "$lock" || { echo "Local operation is locked at $lock" >&2; exit 1; }
  trap 'rmdir "$lock"' EXIT
fi

case "${1:-}" in
  up)
    volumes=$(docker volume ls --format '{{.Name}}')
    if [[ ! -s $runtime/keys.env ]] && grep -qE '^ledgera-local-(chain|app)_' <<<"$volumes"; then
      echo 'Existing local volumes without matching keys. Restore chain/runtime/local/ before starting.' >&2
      exit 1
    fi
    # Compose silently recreates missing volumes, even when the deployment and keys survived.
    if [[ -d $runtime/op ]]; then
      docker volume inspect ledgera-local-chain_{geth,beacon,validator,op-reth-data} >/dev/null
    fi
    if [[ -f $runtime/apps-initialized ]] || grep -q '^ledgera-local-app_' <<<"$volumes"; then
      docker volume inspect ledgera-local-app_{pg,raft1,raft2,raft3,db1,db2,db3} >/dev/null
      test -s "$runtime/op/deployments.json" || { echo 'Missing local deployment for existing app volumes' >&2; exit 1; }
    fi
    deployer=$(bash chain/scripts/op-deployer.sh)
    node chain/scripts/local-genesis.ts "$deployer"
    bash chain/scripts/check-op-reth-image.sh op-reth bash chain/scripts/compose.sh local
    chain up -d --wait l1-geth
    hash=$(geth 'eth.getBlock(0).hash' | jq -er .)
    node chain/scripts/local-genesis.ts "$deployer" "$hash"
    height=$(geth eth.blockNumber | jq -er 'select(type == "number")')
    chain up -d --build --wait
    echo 'Waiting for the local validator to produce a new L1 block'
    wait_for_l1 "eth.blockNumber > $height"
    app deploy
    app up
    touch "$runtime/apps-initialized"
    echo "Local OP Stack: http://127.0.0.1:13000/"
    ;;
  down)
    if [[ -s $runtime/op/deployments.json ]]; then app down; fi
    if [[ -s $runtime/keys.env ]]; then
      running=$(chain ps --status running --services)
      if grep -qx l1-beacon <<<"$running"; then
        # A previous stop may have timed out after stopping the batcher. Its last batch still needs finality.
        if [[ -s $runtime/rollup.json ]]; then
          chain stop op-batcher
          batcher=$(jq -er '.genesis.system_config.batcherAddr | select(test("^0x[0-9a-fA-F]{40}$"))' "$runtime/rollup.json")
          echo 'Waiting for the last batch to finalize on the local L1'
          wait_for_l1 "eth.getTransactionCount('$batcher','finalized') === eth.getTransactionCount('$batcher','pending') && eth.getTransactionCount('$batcher','finalized') === eth.getTransactionCount('$batcher','latest')"
        fi
        if grep -qx l1-validator <<<"$running"; then
          checkpoint boundary
          chain stop l1-validator
        fi
        if ! checkpoint save; then
          echo 'Beacon state not saved. Run local-up to resume validation, then retry local-down.' >&2
          exit 1
        fi
      fi
      chain down
    fi
    ;;
  status)
    chain ps --all
    test -n "$(chain ps -q --status running rpc-proxy)"
    curl -fsS --max-time 5 -H 'Content-Type: application/json' http://127.0.0.1:8545/rollup \
      -d '{"jsonrpc":"2.0","id":1,"method":"optimism_syncStatus"}' |
      jq -e --slurpfile rollup "$runtime/rollup.json" '
        .result | select(.head_l1 and .unsafe_l2 and .safe_l2 and .finalized_l2) |
        {l1: .head_l1.number, l1Finalized: .finalized_l1.number, l2ChainId: $rollup[0].l2_chain_id,
         unsafe: .unsafe_l2.number, safe: .safe_l2.number, finalized: .finalized_l2.number}'
    ;;
  *) echo 'Expected up, down or status' >&2; exit 1 ;;
esac
