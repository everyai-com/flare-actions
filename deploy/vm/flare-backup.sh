#!/usr/bin/env bash
# Back up the Flare VM runner config to R2 with restic (encrypted, deduped).
#   flare-backup backup          snapshot + retention + 5% read-back check
#   flare-backup verify [PCT]    restic check --read-data-subset (default 5%)
#   flare-backup snapshots       list snapshots
#   flare-backup restore <dir>   restore the latest snapshot into <dir>
#                                (never in place; copy files back by hand)
# Config: /etc/flare-runner/backup.env (see backup.env.example), or
# FLARE_BACKUP_ENV=<file>. Repo defaults to
#   s3:https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com/flare-actions-cache/vm-backups/<host>
set -euo pipefail

ENV_FILE="${FLARE_BACKUP_ENV:-/etc/flare-runner/backup.env}"
if [ -f "$ENV_FILE" ]; then set -a; . "$ENV_FILE"; set +a; fi

HOST="${FLARE_BACKUP_HOST:-$(hostname -s)}"
if [ -z "${RESTIC_REPOSITORY:-}" ]; then
  : "${R2_ACCOUNT_ID:?set R2_ACCOUNT_ID or RESTIC_REPOSITORY in $ENV_FILE}"
  RESTIC_REPOSITORY="s3:https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${R2_BUCKET:-flare-actions-cache}/vm-backups/${HOST}"
fi
export RESTIC_REPOSITORY
[ -n "${RESTIC_PASSWORD:-}${RESTIC_PASSWORD_FILE:-}" ] || { echo "set RESTIC_PASSWORD_FILE in $ENV_FILE" >&2; exit 2; }
command -v restic >/dev/null || { echo "restic is required (apt install restic)" >&2; exit 2; }

RUN_USER="${FLARE_RUN_USER:-dev}"
RUN_HOME="$(getent passwd "$RUN_USER" | cut -d: -f6 || true)"
default_paths() {
  echo /etc/flare-runner
  ls -d /etc/systemd/system/flare-* /usr/local/bin/flare-* 2>/dev/null || true
  [ -n "$RUN_HOME" ] && echo "$RUN_HOME/flare-actions/.env"
  echo /etc/ufw /etc/ssh/sshd_config /etc/ssh/sshd_config.d
  echo /etc/fail2ban/jail.local /etc/fail2ban/jail.d
}
# FLARE_BACKUP_PATHS (space-separated) overrides the list, e.g. for tests.
mapfile -t CANDIDATES < <(if [ -n "${FLARE_BACKUP_PATHS:-}" ]; then tr ' ' '\n' <<<"$FLARE_BACKUP_PATHS"; else default_paths; fi)
PATHS=()
for p in "${CANDIDATES[@]}"; do [ -n "$p" ] && [ -e "$p" ] && PATHS+=("$p"); done

log() { printf '{"msg":"%s","host":"%s"}\n' "$*" "$HOST"; }

ensure_repo() {
  restic cat config >/dev/null 2>&1 || { log "initialising repository"; restic init; }
}

cmd="${1:-}"; shift || true
case "$cmd" in
  backup)
    [ "${#PATHS[@]}" -gt 0 ] || { echo "nothing to back up" >&2; exit 1; }
    ensure_repo
    log "backing up ${#PATHS[@]} path(s)"
    restic backup --host "$HOST" --tag flare-vm "${PATHS[@]}"
    restic forget --host "$HOST" --tag flare-vm --prune \
      --keep-daily 14 --keep-weekly 8 --keep-monthly 12
    restic check --read-data-subset "${FLARE_BACKUP_VERIFY_PCT:-5}%"
    log "backup ok"
    ;;
  verify)
    restic check --read-data-subset "${1:-${FLARE_BACKUP_VERIFY_PCT:-5}}%"
    ;;
  snapshots)
    restic snapshots --host "$HOST" "$@"
    ;;
  restore)
    dir="${1:?usage: flare-backup restore <dir> [snapshot]}"
    [ -d "$dir" ] && [ -n "$(ls -A "$dir")" ] && { echo "$dir is not empty" >&2; exit 2; }
    restic restore "${2:-latest}" --host "$HOST" --target "$dir"
    log "restored to $dir"
    ;;
  *) sed -n '2,10p' "$0" >&2; exit 2 ;;
esac
