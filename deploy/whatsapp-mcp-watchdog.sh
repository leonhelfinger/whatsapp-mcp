#!/usr/bin/env bash
set -u

export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

MOUNT_POINT=/mnt/cloud
DATA_DIR=/mnt/cloud/whatsapp-mcp
DB_FILE=/mnt/cloud/whatsapp-mcp/db/whatsapp.db
FS_UUID=f1b7c60f-961e-40b2-94e6-84860d7edc8d
SERVICE=whatsapp-mcp.service
HEALTH_URL=http://127.0.0.1:8080/health
STATE_FILE=/run/whatsapp-mcp-watchdog.state

log() { logger -t whatsapp-mcp-watchdog -- "$*"; }

log_once() {
  local state="$1"
  shift
  local previous=""
  [ -r "$STATE_FILE" ] && previous=$(cat "$STATE_FILE" 2>/dev/null)
  if [ "$previous" != "$state" ]; then
    log "$*"
    printf '%s\n' "$state" > "$STATE_FILE" 2>/dev/null || true
  fi
}

exec 9>/run/whatsapp-mcp-watchdog.lock
flock -n 9 || exit 0

# An auto-deploy holds this lock while it stops the service for `npm ci`.
# Do not mistake that maintenance window for an outage and restart mid-install.
if ! flock -n /run/whatsapp-mcp-autodeploy.lock true 2>/dev/null; then
  exit 0
fi

storage_healthy() {
  timeout 3 test -s "$DB_FILE" 2>/dev/null || return 1
  timeout 3 head -c 1 "$DB_FILE" >/dev/null 2>&1 || return 1
  local opts
  opts=$(findmnt -n -o OPTIONS --target "$MOUNT_POINT" 2>/dev/null) || return 1
  case ",$opts," in
    *,shutdown,*) return 1 ;;
  esac
  return 0
}

service_healthy() {
  curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1
}

if storage_healthy; then
  if service_healthy; then
    log_once healthy "storage and service healthy"
    exit 0
  fi
  log_once service-unhealthy "storage OK but $HEALTH_URL is unhealthy; restarting $SERVICE"
  systemctl restart "$SERVICE"
  exit 0
fi

log_once storage-unhealthy "storage unavailable; beginning auto-recovery"
systemctl stop "$SERVICE" 2>/dev/null || true

if findmnt -rn "$MOUNT_POINT" >/dev/null 2>&1; then
  timeout 10 umount "$MOUNT_POINT" 2>/dev/null || timeout 10 umount -l "$MOUNT_POINT" 2>/dev/null || true
fi

device=$(blkid -U "$FS_UUID" 2>/dev/null | head -n1)
if [ -z "$device" ]; then
  log_once storage-absent "cloud disk $FS_UUID not attached; waiting"
  exit 0
fi

if ! timeout 20 mount "$MOUNT_POINT" 2>/dev/null; then
  log "mount failed for $device; running e2fsck -p"
  timeout 120 e2fsck -p "$device" >/dev/null 2>&1 || true
  if ! timeout 20 mount "$MOUNT_POINT" 2>/dev/null; then
    log_once remount-failed "could not remount $device; will retry"
    exit 1
  fi
fi

if ! storage_healthy; then
  log_once mounted-unhealthy "remount completed but storage check still fails"
  exit 1
fi

log_once recovered "storage remounted from $device; starting $SERVICE"
systemctl start "$SERVICE"
for _ in $(seq 1 30); do
  if service_healthy; then
    log_once recovered-healthy "service healthy after automatic storage recovery"
    exit 0
  fi
  sleep 1
done

log_once service-unhealthy "service did not become healthy after storage recovery"
exit 1
