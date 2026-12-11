#!/bin/bash
set -euo pipefail

usage() {
  printf 'Usage: %s {web|admin|admin-ui} IMAGE\n' "$0" >&2
  exit 2
}

if (( $# != 2 )) || [[ -z $2 ]]; then
  usage
fi

image=$2
case "$1" in
  web)
    container=$(docker run --detach --publish 127.0.0.1::8080 -- "$image")
    cleanup() {
      local status=$?
      if (( status != 0 )); then
        docker logs "$container" >&2 || true
      fi
      docker rm --force "$container" >/dev/null
    }
    trap cleanup EXIT

    origin="http://$(docker port "$container" 8080/tcp)"
    html=$(curl -fsS --retry 5 --retry-all-errors --retry-delay 1 --max-time 10 "$origin/web/")
    grep -Fq '<title>OpenSCP</title>' <<< "$html"
    asset=$(sed -nE 's#.*src="\./(assets/[^"]+\.js)".*#\1#p' <<< "$html")
    test -n "$asset"
    curl -fsS --max-time 10 "$origin/web/$asset" >/dev/null
    exit 0
    ;;
  admin)
    server_entrypoint=out/admin-api/index.mjs
    ;;
  admin-ui)
    server_entrypoint=out/admin-ui-server/index.mjs
    ;;
  *)
    usage
    ;;
esac

test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' -- "$image")" = linux/amd64
docker run --rm --network none --entrypoint node -- "$image" --check "$server_entrypoint"
