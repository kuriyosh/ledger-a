#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

stack=${1:?Set chain, local or ha}
shift
case "$stack" in
  local)
    unset BATCHER_PRIVATE_KEY LOCAL_GENESIS_TIME LOCAL_GENESIS_HASH
    if [[ -s chain/runtime/local/rollup.json ]]; then
      LOCAL_GENESIS_HASH=$(jq -er .genesis.l1.hash chain/runtime/local/rollup.json)
      export LOCAL_GENESIS_HASH
    fi
    export L1_RPC_URL=http://l1-geth:8545 L1_BEACON_URL=http://l1-beacon:9596
    export L1_TRUST_RPC=false BATCHER_MAX_CHANNEL_DURATION=3
    options=(-p ledgera-local-chain --env-file chain/runtime/local/keys.env
      -f chain/compose/docker-compose.chain.yml -f chain/compose/docker-compose.local.yml)
    overlay=
    ;;
  chain|ha)
    options=(--env-file .env --env-file .env.generated -f chain/compose/docker-compose.chain.yml)
    if [[ "$stack" == ha ]]; then
      options+=(--env-file chain/runtime/ha/peers.env -f chain/compose/docker-compose.ha.yml)
    fi
    overlay=${LEDGERA_CHAIN_COMPOSE_OVERLAY:-}
    ;;
  *) echo "Unknown Compose stack: $stack" >&2; exit 1 ;;
esac
if [[ -n "$overlay" ]]; then options+=(-f "$overlay"); fi
if [[ ${1:-} == up ]]; then
  docker compose "${options[@]}" config --format json | node chain/scripts/op-preflight.ts "$stack"
fi
exec docker compose "${options[@]}" "$@"
