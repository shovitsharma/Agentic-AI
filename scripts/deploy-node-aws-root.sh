#!/usr/bin/env bash
set -Eeuo pipefail

readonly APP_ROOT=/opt/tezcall
readonly WORKSPACE=/opt/actions-runner/_work/agent-node/agent-node
readonly COMPOSE_FILE="$APP_ROOT/docker-compose.prod.yml"
readonly DEPLOY_HELPER=/usr/local/lib/tezcall/deploy-node-on-ec2.sh

if [[ "$(id -u)" -ne 0 ]]; then
  echo "This deployment helper must run through its restricted sudo rule." >&2
  exit 1
fi

if [[ ! -d "$WORKSPACE" || ! -f "$WORKSPACE/Dockerfile" || ! -f "$COMPOSE_FILE" || ! -x "$DEPLOY_HELPER" ]]; then
  echo "The runner workspace, production compose file, or root-owned deploy helper is missing." >&2
  exit 1
fi

RELEASE_SHA="$(git -c safe.directory="$WORKSPACE" -C "$WORKSPACE" rev-parse HEAD)"
if [[ ! "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Could not determine a valid release commit." >&2
  exit 1
fi

STAGED_SOURCE="$APP_ROOT/.agent-node-stage-$RELEASE_SHA"
ARCHIVE="$APP_ROOT/.agent-node-release-$RELEASE_SHA.tar.gz"

cleanup() {
  rm -rf "$STAGED_SOURCE" "$ARCHIVE"
}
trap cleanup EXIT

if [[ -e "$APP_ROOT/.agent-node-backup-$RELEASE_SHA" ]]; then
  echo "A backup for release $RELEASE_SHA already exists; refusing to overwrite it." >&2
  exit 1
fi

rm -rf "$STAGED_SOURCE"
tar --create --gzip --file="$ARCHIVE" \
  --directory="$WORKSPACE" \
  --exclude='.env*' \
  --exclude='*/.env*' \
  --exclude='./.env*' \
  --exclude='./*/.env*' \
  --exclude='.git' \
  --exclude='*/.git' \
  --exclude='node_modules' \
  --exclude='*/node_modules' \
  .
mkdir -p "$STAGED_SOURCE"
tar --extract --gzip --file="$ARCHIVE" --directory="$STAGED_SOURCE"

bash "$DEPLOY_HELPER" "$STAGED_SOURCE" "$RELEASE_SHA" "$ARCHIVE"
