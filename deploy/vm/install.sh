#!/usr/bin/env bash
# Install / re-install the Flare runner on a Linux VM (Ubuntu 24.04+).
#   sudo deploy/vm/install.sh [--user dev] [--seats N] [--force-env] [--dry-run]
# Idempotent. Sizes seats to CPU/RAM (1 vCPU + 3 GB each, 1 GB kept for
# the host), writes /etc/flare-runner/runner.env (kept if present unless
# --force-env), installs flare-runner@.service + the prune timer, and
# enables flare-runner@1..N. Never reads or writes the token in .env.
set -euo pipefail

RUN_USER=dev
SEATS=""
FORCE_ENV=0
DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --user) RUN_USER="$2"; shift 2 ;;
    --seats) SEATS="$2"; shift 2 ;;
    --force-env) FORCE_ENV=1; shift ;;
    --dry-run) DRY=1; shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

run() { if [ "$DRY" = 1 ]; then echo "+ $*"; else "$@"; fi; }
write() { # write <path> <mode> (content on stdin)
  if [ "$DRY" = 1 ]; then echo "+ write $1"; sed 's/^/    /'; else install -m "$2" /dev/stdin "$1"; fi
}

[ "$DRY" = 1 ] || [ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 2; }
command -v docker >/dev/null || { echo "docker is required" >&2; exit 2; }
id "$RUN_USER" >/dev/null 2>&1 || { echo "no user $RUN_USER" >&2; exit 2; }

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
UID_GID="$(id -u "$RUN_USER"):$(id -g "$RUN_USER")"

CPUS="$(nproc)"
MEM_GB="$(awk '/MemTotal/ { printf "%d", $2 / 1048576 }' /proc/meminfo)"
if [ -z "$SEATS" ]; then
  by_mem=$(( (MEM_GB - 1) / 3 ))
  SEATS=$(( CPUS < by_mem ? CPUS : by_mem ))
  [ "$SEATS" -ge 1 ] || SEATS=1
fi
SEAT_MEM=$(( (MEM_GB - 1) / SEATS )); [ "$SEAT_MEM" -ge 1 ] || SEAT_MEM=1
SEAT_CPU=$(awk -v c="$CPUS" -v s="$SEATS" 'BEGIN { printf "%.2g", c / s }')
echo "host: ${CPUS} vCPU, ${MEM_GB} GB -> ${SEATS} seat(s) at ${SEAT_CPU} CPU / ${SEAT_MEM} GB"

run usermod -aG docker "$RUN_USER"
run install -d -o "$RUN_USER" -g "$RUN_USER" /var/lib/flare /var/lib/flare/work /var/lib/flare/cache
run install -d -m 755 /etc/flare-runner
run docker build -q -t flare-job:bookworm -f "$HERE/Dockerfile.job" "$HERE"

if [ ! -f /etc/flare-runner/runner.env ] || [ "$FORCE_ENV" = 1 ]; then
  sed -e "s|--user 1000:1000|--user $UID_GID|" \
      -e "s|--memory 3g --cpus 1|--memory ${SEAT_MEM}g --cpus ${SEAT_CPU}|" \
      "$HERE/runner.env.example" | write /etc/flare-runner/runner.env 644
else
  echo "keeping /etc/flare-runner/runner.env (--force-env to regenerate)"
  # Upgrade the old pip-less default in place; a custom image stays.
  [ "$DRY" = 1 ] || sed -i 's|^FLARE_DEFAULT_CONTAINER=node:24-bookworm$|FLARE_DEFAULT_CONTAINER=flare-job:bookworm|' /etc/flare-runner/runner.env
fi

sed -e "s|^User=dev|User=$RUN_USER|" -e "s|^Group=dev|Group=$RUN_USER|" \
    -e "s|^WorkingDirectory=.*|WorkingDirectory=$REPO|" \
    -e "s|--user 1000:1000|--user $UID_GID|" \
    "$HERE/flare-runner@.service" | write /etc/systemd/system/flare-runner@.service 644
write /usr/local/bin/flare-prune 755 < "$HERE/flare-prune.sh"
write /etc/systemd/system/flare-prune.service 644 < "$HERE/flare-prune.service"
write /etc/systemd/system/flare-prune.timer 644 < "$HERE/flare-prune.timer"
write /usr/local/bin/flare-backup 755 < "$HERE/flare-backup.sh"
sed -e "s|^ExecStart=.*|Environment=FLARE_RUN_USER=$RUN_USER\nExecStart=/usr/local/bin/flare-backup backup|" \
    "$HERE/flare-backup.service" | write /etc/systemd/system/flare-backup.service 644
write /etc/systemd/system/flare-backup.timer 644 < "$HERE/flare-backup.timer"

[ -f "$REPO/.env" ] || echo "warning: $REPO/.env missing — add FLARE_ACTIONS_URL + RUNNER_TOKEN (chmod 600) or pair with npm run runner -- --pair <CODE>" >&2

run systemctl daemon-reload
run systemctl enable --now flare-prune.timer
# Off-VM config backups need R2 creds + a restic password; opt in by creating
# /etc/flare-runner/backup.env (see deploy/vm/backup.env.example and BACKUP.md).
if [ -f /etc/flare-runner/backup.env ]; then
  command -v restic >/dev/null || run apt-get install -y restic
  run systemctl enable --now flare-backup.timer
else
  echo "backups off: create /etc/flare-runner/backup.env (deploy/vm/BACKUP.md) and re-run"
fi
for i in $(seq 1 "$SEATS"); do run systemctl enable flare-runner@"$i"; run systemctl restart flare-runner@"$i"; done
# Seats beyond the new count (host shrank or --seats lowered) drain + stop.
for unit in $(systemctl list-units --plain --no-legend 'flare-runner@*' 2>/dev/null | awk '{print $1}'); do
  n="${unit#flare-runner@}"; n="${n%.service}"
  if [ "$n" -gt "$SEATS" ] 2>/dev/null; then run systemctl disable --now "$unit"; fi
done
echo "done: journalctl -u 'flare-runner@*' -f"
