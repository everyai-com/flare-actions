#!/usr/bin/env bash
# Deploy the self-hosted Flare server: one immutable image, health-gated,
# with automatic rollback.
#   deploy.sh <image@sha256:...|image:tag>   deploy (":latest" refused)
#   deploy.sh rollback                       back to the previous image
#   deploy.sh status                         current + previous image
# State: $FLARE_DEPLOY_DIR (default /var/lib/flare-deploy): current, previous.
# Compose file: $FLARE_COMPOSE (default /opt/flare/apps/server/compose.yaml).
set -euo pipefail

STATE="${FLARE_DEPLOY_DIR:-/var/lib/flare-deploy}"
COMPOSE_FILE="${FLARE_COMPOSE:-/opt/flare/apps/server/compose.yaml}"
HEALTH_URL="${FLARE_HEALTH_URL:-http://127.0.0.1:${FLARE_PORT:-8787}/healthz}"
HEALTH_TIMEOUT="${FLARE_HEALTH_TIMEOUT:-60}"
SERVICES=(${FLARE_DEPLOY_SERVICES:-flare docker-proxy litestream})
mkdir -p "$STATE"

log() { printf '{"msg":"%s"}\n' "$*"; }
compose() { FLARE_IMAGE="$1" docker compose -f "$COMPOSE_FILE" "${@:2}"; }

healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT))
  while [ $SECONDS -lt $deadline ]; do
    if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

activate() {
  local image="$1"
  compose "$image" up -d --remove-orphans "${SERVICES[@]}"
  healthy
}

cmd="${1:-}"
case "$cmd" in
  status)
    echo "current:  $(cat "$STATE/current" 2>/dev/null || echo none)"
    echo "previous: $(cat "$STATE/previous" 2>/dev/null || echo none)"
    ;;
  rollback)
    prev="$(cat "$STATE/previous" 2>/dev/null || true)"
    [ -n "$prev" ] || { echo "no previous image to roll back to" >&2; exit 2; }
    log "rolling back to $prev"
    activate "$prev" || { log "rollback image is unhealthy too"; exit 1; }
    cur="$(cat "$STATE/current" 2>/dev/null || true)"
    echo "$prev" > "$STATE/current"; echo "$cur" > "$STATE/previous"
    log "rolled back"
    ;;
  ""|-h|--help) sed -n '2,9p' "$0" >&2; exit 2 ;;
  *)
    image="$cmd"
    case "$image" in
      *:latest|*:latest@*) echo "refusing :latest; deploy an immutable tag or digest" >&2; exit 2 ;;
      *@sha256:*|*:*) ;;
      *) echo "image must carry a tag or digest" >&2; exit 2 ;;
    esac
    docker image inspect "$image" >/dev/null 2>&1 || docker pull -q "$image" >/dev/null
    cur="$(cat "$STATE/current" 2>/dev/null || true)"
    log "deploying $image (from ${cur:-nothing})"
    if activate "$image"; then
      [ "$cur" != "$image" ] && [ -n "$cur" ] && echo "$cur" > "$STATE/previous"
      echo "$image" > "$STATE/current"
      log "deployed $image"
    else
      log "health check failed for $image"
      if [ -n "$cur" ]; then
        log "rolling back to $cur"
        activate "$cur" && log "rolled back to $cur" || log "ROLLBACK UNHEALTHY: page a human"
      fi
      exit 1
    fi
    ;;
esac
