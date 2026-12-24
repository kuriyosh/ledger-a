#!/usr/bin/env bash
set -euo pipefail

project="ledgera-e2e-$(node -p 'crypto.randomUUID()')"
work=$(mktemp -d)
export RAFT_DIR="$work/network"
unset COMPOSE_PROFILES
export RAFT_CONSENSUS_SUBNET=${E2E_CONSENSUS_SUBNET:-10.239.51.0/24}
export RAFT_RPC_SUBNET=${E2E_RPC_SUBNET:-10.239.52.0/24}
export RAFT_APP_SUBNET=${E2E_APP_SUBNET:-10.239.53.0/24}
compose() {
  docker compose -p "$project" --env-file "$RAFT_DIR/roles.env" \
    -f docker-compose.raft.yml -f "$work/ports.yml" "$@"
}
cleanup() {
  if [[ -f "$RAFT_DIR/roles.env" ]]; then
    compose --profile apps --profile demo down -v --rmi local --remove-orphans || {
      echo "Cleanup failed: $project ($work)" >&2
      exit 1
    }
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
printf '%s\n' 'services:' '  rpc:' '    ports: !override ["127.0.0.1::8545"]' \
  '  web:' '    ports: !override ["127.0.0.1::3000"]' > "$work/ports.yml"
node --input-type=module -e 'import {initialize} from "./chain/scripts/raft-bootstrap.ts"; await initialize(process.env.RAFT_DIR)'
# Compose では親シェルの変数が試験用の --env-file より優先される。
while IFS='=' read -r name _; do unset "$name"; done < "$RAFT_DIR/roles.env"
compose up --build -d
RAFT_RPC_URL="http://$(compose port rpc 8545)"
export RAFT_RPC_URL
wait_for() {
  curl --retry 45 --retry-all-errors --retry-delay 1 --max-time 3 -fsS "$1" -o /dev/null
}
wait_for "$RAFT_RPC_URL/leader"
node --input-type=module -e 'import {deploy} from "./chain/scripts/raft-bootstrap.ts"; await deploy(process.env.RAFT_DIR, process.env.RAFT_RPC_URL)'
export DEMO_MODE=true
compose --profile apps --profile demo up --build -d postgres gateway indexer auditor vasp-a vasp-b consortium demo-tools web
LEDGERA_WEB_URL="http://$(compose port web 3000)"
export LEDGERA_WEB_URL
wait_for "$LEDGERA_WEB_URL/api/indexer/v1/status"
wait_for "$LEDGERA_WEB_URL/api/demo/v1/issuer/overview"
wait_for "$LEDGERA_WEB_URL/issuer"
compose --profile apps exec -T auditor node --input-type=module -e '
  for (const url of ["http://vasp-a:8621", "http://vasp-b:8622", "http://gateway:8610", "http://auditor:8650"]) {
    for(let i=0;;i++) {
      if ((await fetch(`${url}/healthz`,{signal:AbortSignal.timeout(1500)}).catch(()=>null))?.ok) break;
      if(i>=60) throw Error(`Service not ready: ${url}`);
      await new Promise(resolve=>setTimeout(resolve,500));
    }
  }
  for(const path of ["","?after=0193f836-a000-7000-8000-000000000001"]) {
    const reply=await fetch(`http://vasp-a:8621/vasp/v1/audit/intents${path}`);
    if(reply.status!==401)throw Error("Audit route must require a dedicated credential");
  }'
node chain/scripts/e2e-raft.ts
compose --profile apps exec -T postgres psql -v ON_ERROR_STOP=1 -U ledgera -d ledgera < e2e/check-privacy.sql
export DEMO_MODE=false
compose --profile apps --profile demo stop demo-tools
[[ -z $(compose --profile apps --profile demo ps --status running -q demo-tools) ]]
compose --profile apps up -d web
LEDGERA_WEB_URL="http://$(compose port web 3000)"
wait_for "$LEDGERA_WEB_URL/api/indexer/v1/status"
for path in /issuer /api/demo/v1/issuer/overview; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' "$LEDGERA_WEB_URL$path")
  echo "DEMO_MODE=false: $path returned HTTP $code"
  [[ $code == 404 ]]
done
