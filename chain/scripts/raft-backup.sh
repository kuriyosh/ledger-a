#!/usr/bin/env bash
set -euo pipefail
umask 077

runtime=${RAFT_DIR:-chain/runtime/raft}
compose=(docker compose --env-file "$runtime/roles.env" -f docker-compose.raft.yml)
peer=$("${compose[@]}" ps -q etcd1)
test -n "$peer"
image=$(docker inspect --format '{{.Image}}' "$peer")
destination=$(mktemp -d "$(realpath "$runtime")/snapshot.XXXXXXXX")
args=(--rm --user "$(id -u):$(id -g)" --mount "type=bind,src=$destination,dst=/backup")

docker run "${args[@]}" --network "container:$peer" --entrypoint /usr/local/bin/etcdctl "$image" \
  --endpoints=http://127.0.0.1:2379 snapshot save /backup/journal.db
docker run "${args[@]}" --network none --entrypoint /usr/local/bin/etcdutl "$image" \
  snapshot status /backup/journal.db -w json >"$destination/status.json"
cp "$runtime/genesis.json" "$destination/"
if test -f "$runtime/deployments.json"; then
  cp "$runtime/deployments.json" "$destination/"
fi
(cd "$destination" && sha256sum journal.db ./*.json >SHA256SUMS)
printf '%s\n' "$destination"
