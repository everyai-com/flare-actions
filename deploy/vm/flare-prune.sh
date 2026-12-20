#!/bin/sh
# Disk hygiene for a Flare runner VM (run by flare-prune.timer).
# Leaves running containers, recent images and the dependency caches alone.
set -u
docker container prune -f --filter "until=2h"
docker image prune -af --filter "until=${FLARE_PRUNE_IMAGE_AGE:-168h}"
docker volume prune -f
docker builder prune -af --filter "until=${FLARE_PRUNE_IMAGE_AGE:-168h}"
# Orphaned job workspaces (seats wipe their own on start; this catches
# removed seats). Playwright/npm caches over the cap get reset.
find /var/lib/flare/work -mindepth 2 -maxdepth 2 -name 'flare-job-*' -mmin +360 -exec rm -rf {} + 2>/dev/null
cap_gb="${FLARE_CACHE_MAX_GB:-20}"
for d in /var/lib/flare/cache/*; do
  [ -d "$d" ] || continue
  used_gb=$(du -s --block-size=1G "$d" | cut -f1)
  if [ "$used_gb" -gt "$cap_gb" ]; then
    echo "cache $d at ${used_gb}G > ${cap_gb}G, clearing"
    find "$d" -mindepth 1 -delete
  fi
done
df -h / /var/lib/docker 2>/dev/null
