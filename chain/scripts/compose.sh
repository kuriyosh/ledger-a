#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

stack=${1:?Set chain or ha}
shift
case "$stack" in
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
exec docker compose "${options[@]}" "$@"
