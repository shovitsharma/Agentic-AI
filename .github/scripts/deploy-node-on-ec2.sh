#!/usr/bin/env bash
set -Eeuo pipefail

if [[ $# -ne 3 ]]; then
  echo "Usage: deploy-node-on-ec2.sh <staged-source> <release-sha> <archive>" >&2
  exit 2
fi

STAGED_SOURCE="$1"
RELEASE_SHA="$2"
ARCHIVE="$3"
APP_ROOT=/opt/tezcall
CURRENT_SOURCE="$APP_ROOT/agent-node"
BACKUP_SOURCE="$APP_ROOT/.agent-node-backup-$RELEASE_SHA"
COMPOSE_FILE="$APP_ROOT/docker-compose.prod.yml"

if [[ ! -f "$COMPOSE_FILE" || ! -d "$CURRENT_SOURCE" || ! -f "$STAGED_SOURCE/Dockerfile" ]]; then
  echo "The production Node source or Docker Compose files are missing." >&2
  exit 1
fi

if [[ -e "$BACKUP_SOURCE" ]]; then
  echo "A backup for release $RELEASE_SHA already exists; refusing to overwrite it." >&2
  exit 1
fi

rollback_on_failure() {
  local exit_code=$?
  trap - EXIT

  if [[ "$exit_code" -ne 0 && -d "$BACKUP_SOURCE" ]]; then
    echo "Node release failed; restoring the previous source and container." >&2
    rm -rf "$CURRENT_SOURCE"
    mv "$BACKUP_SOURCE" "$CURRENT_SOURCE"
    docker compose -f "$COMPOSE_FILE" up -d --build --no-deps agent-node || true
  fi

  rm -rf "$STAGED_SOURCE" "$ARCHIVE"
  exit "$exit_code"
}
trap rollback_on_failure EXIT

# Drop stale image tags (hand-made rollback-*/before-* copies pile up ~2.6GB
# each and once filled the disk). Keeps :latest plus the 2 newest tags per
# image. `docker rmi` refuses images backing a running container, and every
# failure here is swallowed, so this can neither break the live service nor
# fail a healthy deploy.
prune_stale_images() {
  for repo in tezcall-agent-node tezcall-agent-python; do
    mapfile -t stale < <(docker images "$repo" --format '{{.Tag}} {{.CreatedAt}}' 2>/dev/null \
      | grep -v '^latest ' | sort -rk2 | tail -n +3 | cut -d' ' -f1 || true)
    for tag in ${stale[@]:-}; do
      docker rmi "$repo:$tag" >/dev/null 2>&1 || true
    done
  done
  docker image prune -f >/dev/null 2>&1 || true
  return 0
}

cd "$APP_ROOT"
mv "$CURRENT_SOURCE" "$BACKUP_SOURCE"
mv "$STAGED_SOURCE" "$CURRENT_SOURCE"

docker compose -f "$COMPOSE_FILE" up -d --build --no-deps agent-node

for attempt in $(seq 1 24); do
  if curl --fail --silent --max-time 5 \
    http://127.0.0.1:5000/api/health |
    grep --quiet --extended-regexp '"status"[[:space:]]*:[[:space:]]*"ok"'; then
    rm -rf "$BACKUP_SOURCE"
    prune_stale_images || true
    echo "Node release $RELEASE_SHA is healthy."
    exit 0
  fi
  sleep 5
done

echo "Node health check did not pass for release $RELEASE_SHA." >&2
exit 1
