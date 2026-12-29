#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
export LEDGERA_CHAIN_NETWORK=ledgera-chain LEDGERA_OP_ENV=op
runtime=chain/runtime
project=ledgera-op-app
case "${APP_MODE:-devnet}" in
  local)
    export OP_RPC_URL=http://op-reth:8545 LEDGERA_CHAIN_NETWORK=ledgera-local-chain LEDGERA_OP_ENV=op-local
    runtime=chain/runtime/local
    project=ledgera-local-app
    ;;
  devnet) export OP_RPC_URL=http://op-reth:8545 ;;
  devnet-ha) export OP_RPC_URL=ha ;;
  *) echo "Set APP_MODE=local, devnet or devnet-ha" >&2; exit 1 ;;
esac
if [[ "$1" == deploy ]]; then
  url=$OP_RPC_URL
  if [[ $url == ha ]]; then
    id=$(bash chain/scripts/compose.sh ha run -T --rm --no-deps ha-control node --input-type=module - leader < chain/scripts/ha-control.mjs)
    [[ $id =~ ^[123]$ ]]
    url=http://op-reth-$id:8545
  fi
  if [[ ${APP_MODE:-} == local ]]; then
    id=$(jq -er .l2_chain_id "$runtime/rollup.json")
  else
    id=$(node --env-file=.env -p 'process.env.L2_CHAIN_ID')
  fi
  lock=$runtime/op-bootstrap.lock
  mkdir "$lock"
  trap 'rmdir "$lock"' EXIT
  mounts=(--mount "type=bind,source=$PWD/$runtime,target=/app/$runtime")
  for path in package.json node_modules packages/config chain/scripts contracts/out; do
    mounts+=(--mount "type=bind,source=$PWD/$path,target=/app/$path,readonly")
  done
  if [[ ${APP_MODE:-} != local ]]; then
    mounts+=(--mount "type=bind,source=$PWD/.env.generated,target=/app/.env.generated,readonly")
    if [[ -d chain/runtime/local ]]; then mounts+=(--tmpfs /app/chain/runtime/local); fi
  fi
  docker run --rm --user "$(id -u):$(id -g)" --network "$LEDGERA_CHAIN_NETWORK" \
    "${mounts[@]}" \
    -w /app -e "APP_MODE=${APP_MODE:-devnet}" -e "L2_CHAIN_ID=$id" -e "OP_RPC_URL=$url" "$NODE_IMAGE" node chain/scripts/op-bootstrap.ts
  exit
fi
export OP_DIR=./$runtime/op
test -s "$OP_DIR/deployments.json" || { echo "Missing deployment in $OP_DIR" >&2; exit 1; }
if [[ ${APP_MODE:-} == local ]]; then
  # Compose gives exported variables precedence over the generated local credentials.
  while IFS='=' read -r name _; do
    [[ $name =~ ^[A-Z][A-Z0-9_]+$ ]] && unset "$name"
  done < "$OP_DIR/roles.env"
fi
OP_DAILY_WEI=$(node --env-file-if-exists=.env -p 'process.env.OP_DAILY_WEI || "100000000000000000"')
DEMO_MODE=$(node --env-file-if-exists=.env -p 'process.env.DEMO_MODE === "true"')
export OP_DAILY_WEI DEMO_MODE
compose=(docker compose -p "$project" --env-file "$OP_DIR/roles.env" -f docker-compose.op.yml --profile apps --profile demo)
case "$1" in
  up)
    services=(rpc postgres gateway indexer auditor vasp-a vasp-b consortium web)
    if [[ $DEMO_MODE == true ]]; then services+=(demo-tools); else "${compose[@]}" stop demo-tools; fi
    "${compose[@]}" up -d --build "${services[@]}"
    for url in http://127.0.0.1:18545/leader http://127.0.0.1:13000/api/indexer/v1/status; do
      curl --retry 60 --retry-all-errors --retry-delay 1 --max-time 3 -fsS "$url" -o /dev/null
    done
    "${compose[@]}" exec -T web node --input-type=module <<'JS'
import { setTimeout as sleep } from 'node:timers/promises';
const services = ['gateway:8610', 'vasp-a:8621', 'vasp-b:8622', 'consortium:8630', 'auditor:8650'];
if (process.env.DEMO_MODE === 'true') services.push('demo-tools:8660');
await Promise.all(services.map(async service => {
  const deadline = Date.now() + 60000;
  do {
    const res = await fetch(`http://${service}/healthz`, {signal: AbortSignal.timeout(2000)}).catch(() => null);
    if (res?.ok) return;
    await sleep(1000);
  } while (Date.now() < deadline);
  throw Error(`Service not ready: ${service}`);
}));
JS
    ;;
  e2e)
    [[ ${APP_MODE:-} == local ]] || { echo "E2E requires local OP Stack" >&2; exit 1; }
    "${compose[@]}" exec -T web node --input-type=module <<'JS'
import assert from 'node:assert/strict';
assert.equal(process.env.LEDGERA_NETWORK, 'op-local');
assert.equal(process.env.DEMO_MODE, 'true');
for (const path of ["", "?after=0193f836-a000-7000-8000-000000000001"]) {
  const res = await fetch(`http://vasp-a:8621/vasp/v1/audit/intents${path}`, { signal: AbortSignal.timeout(5000) });
  assert.equal(res.status, 401, "Audit route must require a dedicated credential");
}
JS
    node chain/scripts/e2e-local.ts
    "${compose[@]}" exec -T postgres psql -v ON_ERROR_STOP=1 -U ledgera -d ledgera < e2e/check-privacy.sql
    ;;
  down) "${compose[@]}" down ;;
  config) "${compose[@]}" config -q ;;
  *) exit 1 ;;
esac
