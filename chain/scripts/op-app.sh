#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
case "${APP_MODE:-devnet}" in
  devnet) export OP_RPC_URL=http://op-reth:8545 ;;
  devnet-ha) export OP_RPC_URL=ha ;;
  *) echo "Set APP_MODE=devnet or devnet-ha" >&2; exit 1 ;;
esac
if [[ "$1" == deploy ]]; then
  url=$OP_RPC_URL
  if [[ $url == ha ]]; then
    id=$(bash chain/scripts/compose.sh ha run -T --rm --no-deps ha-control node --input-type=module - leader < chain/scripts/ha-control.mjs)
    [[ $id =~ ^[123]$ ]]
    url=http://op-reth-$id:8545
  fi
  id=$(node --env-file=.env -p 'process.env.L2_CHAIN_ID')
  lock=chain/runtime/op-bootstrap.lock
  mkdir "$lock"
  trap 'rmdir "$lock"' EXIT
  docker run --rm --user "$(id -u):$(id -g)" --network ledgera-chain \
    --mount "type=bind,source=$PWD,target=/app,readonly" \
    --mount "type=bind,source=$PWD/chain/runtime,target=/app/chain/runtime" \
    -w /app -e "L2_CHAIN_ID=$id" -e "OP_RPC_URL=$url" "$NODE_IMAGE" node chain/scripts/op-bootstrap.ts
  exit
fi
export RAFT_DIR=./chain/runtime/op
export OP_DAILY_WEI=$(node --env-file=.env -p 'process.env.OP_DAILY_WEI || "100000000000000000"')
export DEMO_MODE=$(node --env-file=.env -p 'process.env.DEMO_MODE === "true"')
test -s "$RAFT_DIR/deployments.json" || { echo "Run mise run l2-bootstrap first" >&2; exit 1; }
compose=(docker compose -p ledgera-op-app --env-file "$RAFT_DIR/roles.env" -f docker-compose.raft.yml -f docker-compose.op.yml --profile apps --profile demo)
case "$1" in
  up)
    services=(rpc postgres gateway indexer auditor vasp-a vasp-b consortium web)
    if [[ $DEMO_MODE == true ]]; then services+=(demo-tools); else "${compose[@]}" stop demo-tools; fi
    "${compose[@]}" up -d --build "${services[@]}" ;;
  down) "${compose[@]}" down ;;
  config) "${compose[@]}" config -q ;;
  *) exit 1 ;;
esac
