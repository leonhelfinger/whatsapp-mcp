#!/usr/bin/env bash
set -euo pipefail

REPO_DIR=/opt/whatsapp-mcp
DB_PATH=/mnt/cloud/whatsapp-mcp/db/whatsapp.db
BACKUP_DIR=/var/backups/whatsapp-mcp
LOCK_PATH=/run/whatsapp-mcp-autodeploy.lock
HEALTH_URL="http://127.0.0.1:${PORT:-8080}/health"
SERVICE=whatsapp-mcp.service

log() { printf '%s whatsapp-mcp-autodeploy: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

SERVICE_STOPPED=0
cleanup_stopped_service() {
  if [ "$SERVICE_STOPPED" -eq 1 ] && ! systemctl is-active --quiet "$SERVICE"; then
    log "deployment exited while $SERVICE was stopped; starting it"
    systemctl start "$SERVICE" || true
  fi
}
trap cleanup_stopped_service EXIT

exec 9>"$LOCK_PATH"
if ! flock -n 9; then
  log "another auto-deploy is already running; skipping"
  exit 0
fi

cd "$REPO_DIR"
git fetch origin main --quiet

LOCAL_SHA=$(git rev-parse HEAD)
REMOTE_SHA=$(git rev-parse origin/main)

if [ "$LOCAL_SHA" = "$REMOTE_SHA" ]; then
  log "already at origin/main ($LOCAL_SHA); no action"
  exit 0
fi

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  log "tracked working-tree changes present; refusing to overwrite them"
  exit 1
fi

log "update detected: $LOCAL_SHA -> $REMOTE_SHA"
PREV_SHA=$LOCAL_SHA

if [ ! -f "$DB_PATH" ]; then
  log "database not found at $DB_PATH; aborting before pull"
  exit 1
fi

mkdir -p "$BACKUP_DIR"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
BACKUP="$BACKUP_DIR/whatsapp-autodeploy-$STAMP.db"
python3 - "$DB_PATH" "$BACKUP" <<'PY'
import sqlite3
import sys

src = sqlite3.connect(sys.argv[1])
dst = sqlite3.connect(sys.argv[2])
with dst:
    src.backup(dst)
dst.close()
src.close()
PY
log "database backup created: $BACKUP"

# Keep the three newest auto-deploy backups (manual backups are untouched).
ls -1t "$BACKUP_DIR"/whatsapp-autodeploy-*.db | tail -n +4 | while IFS= read -r old; do
  rm -f -- "$old"
done

rollback() {
  log "ERROR: deployment failed; rolling back to $PREV_SHA" >&2
  set +e
  systemctl stop "$SERVICE" 2>/dev/null || true
  SERVICE_STOPPED=1
  git reset --hard "$PREV_SHA"
  npm ci --no-audit --no-fund
  npm run build
  systemctl restart "$SERVICE"
  systemctl is-active --quiet "$SERVICE" && log "rollback restart completed" || log "rollback service is not active"
  exit 1
}

if ! git checkout main; then
  log "could not checkout main; aborting"
  exit 1
fi
if ! git pull --ff-only origin main; then
  log "git pull --ff-only failed"
  rollback
fi

NEW_SHA=$(git rev-parse HEAD)
log "pulled $NEW_SHA"

if [ ! -d node_modules ] || ! git diff --quiet "$PREV_SHA" "$NEW_SHA" -- package-lock.json package.json; then
  # npm ci removes node_modules while it runs. Stop the server (and let the
  # watchdog see the deploy lock) so it is not restarted mid-install.
  log "dependency change detected; stopping $SERVICE before npm ci"
  if ! systemctl stop "$SERVICE"; then
    log "could not stop $SERVICE before npm ci"
    rollback
  fi
  SERVICE_STOPPED=1
  if ! npm ci --no-audit --no-fund; then
    log "npm ci failed"
    rollback
  fi
else
  log "dependencies unchanged; skipping npm ci"
fi

if ! npm run build; then
  log "build failed"
  rollback
fi

if ! systemctl restart "$SERVICE"; then
  log "systemctl restart failed"
  rollback
fi

healthy=0
for _ in $(seq 1 30); do
  if curl -fsS -m 2 "$HEALTH_URL" >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 1
done

if [ "$healthy" -ne 1 ]; then
  log "health check failed after 30s: $HEALTH_URL"
  rollback
fi

log "deployed $NEW_SHA successfully"
SERVICE_STOPPED=0
