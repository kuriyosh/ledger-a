#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."

mkdir -p chain/.deployer
lock=chain/.deployer/l1-operation.lock
if ! mkdir "$lock" 2>/dev/null; then
  echo "Deployment is locked at $lock" >&2
  exit 1
fi
trap 'rmdir "$lock"' EXIT
deployer=$(bash chain/scripts/op-deployer.sh)
node --env-file-if-exists=.env --env-file=.env.generated chain/scripts/deploy-l1.ts "$deployer"
