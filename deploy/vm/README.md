# Flare runner on a Linux VM

> Provenance: agent-drafted. Per-job containers verified on the Hostinger VM (Ubuntu 24.04, 2 vCPU / 8 GB) on 2026-12-20 by dispatching a run and reading its GitHub commit statuses. The install script, drain, disk guard and health log (this section's later additions) were checked in a cloud sandbox on 2026-12-20 with `install.sh --dry-run` and a local runner smoke run (`FLARE_MIN_FREE_GB` refusal, health line, SIGTERM stop), not yet on the VM.

## Install

1. Host: key-only SSH, ufw, fail2ban, unattended-upgrades, Docker, Node 24 at `/usr/bin/node`.
2. `git clone https://github.com/everyai-com/flare-actions ~/flare-actions && cd ~/flare-actions && npm ci`
3. Put `FLARE_ACTIONS_URL` and `RUNNER_TOKEN` in `~/flare-actions/.env` (`chmod 600`), or pair: `npm run runner -- --pair <CODE>`.
4. `sudo deploy/vm/install.sh --user dev` (add `--dry-run` to preview, `--seats N` to override sizing).
5. `journalctl -u 'flare-runner@*' -f`

`install.sh` is idempotent. It gives each seat 1 vCPU + 3 GB (1 GB kept for the host) — a 2 vCPU / 8 GB box gets two seats at `--cpus 1 --memory 3g` — writes `/etc/flare-runner/runner.env` from [`runner.env.example`](runner.env.example) (kept on re-runs unless `--force-env`), installs `flare-runner@.service` and the prune timer, enables `flare-runner@1..N`, and drains away seats beyond N. It never touches `.env`.

## What runs

- **Per-job containers.** `FLARE_DEFAULT_CONTAINER` runs every step of a job without its own `container:` in a fresh `docker run --rm` container with the checkout at `/work`. `FLARE_CONTAINER_ARGS` adds `docker run` flags (user, memory, CPU, pids). Only job env and `FLARE_*` vars cross into the container, never the runner token.
- **Dependency caches.** `FLARE_CACHE_DIR` bind-mounts `npm/`, `pnpm/` and `ms-playwright/` under it into every job container and points `npm_config_cache`, `npm_config_store_dir` (pnpm) and `PLAYWRIGHT_BROWSERS_PATH` at them, so installs and browser downloads are shared across jobs and seats. Jobs with their own `container:` image skip the Playwright mount, so images that bake browsers in (e.g. `mcr.microsoft.com/playwright`) keep them.
- **Disk hygiene.** Each seat's jobs live under `FLARE_WORK_DIR` (`/var/lib/flare/work/<seat>`), wiped of stale `flare-job-*` dirs on start and per job as before. `flare-prune.timer` (every 6h) prunes stopped containers, images unused for 7 days (`FLARE_PRUNE_IMAGE_AGE`), dangling volumes and build cache, orphaned workspaces, and resets any cache dir over `FLARE_CACHE_MAX_GB` (default 20). With `FLARE_MIN_FREE_GB` set, the runner refuses to claim while the job root or any `FLARE_DISK_PATHS` path is below it, logging `low disk, refusing jobs` at most every 5 minutes.
- **Drain on stop.** The unit runs node directly so SIGTERM reaches the runner: the first signal stops new claims and lets the running job finish (`TimeoutStopSec=45min`), a second exits at once. `systemctl restart` therefore waits for the current job.
- **Health.** Every `FLARE_HEALTH_INTERVAL_S` (300) a `runner health` JSON line (busy, draining, jobs, failures, last job, disk, RSS) goes to journald under `flare-runner-<seat>`.
- **Down alerts.** At start and on each health beat a seat POSTs `/v1/runners/heartbeat` as `<hostname>/<seat>` (`FLARE_SEAT` = the systemd instance; override the host with `FLARE_HOST`), including any low disk paths. The worker's per-minute cron (production only, `presence.ts`) sends one message through the run-notification path (email to dashboard users via `NOTIFY_FROM_EMAIL`/`notify_from_email`, plus `notify_webhook_url` when set) per change: a seat quiet 11+ min, every seat on a host quiet 16+ min (VM down), a seat on low disk, and each recovery. `GET /v1/runners` lists seats. Seats not seen for 7 days are forgotten. Provenance: agent-drafted; state machine covered by `presence.test.ts` (2026-12-20), not yet run against the VM.

All of these knobs are opt-in env vars: a Mac runner without them behaves exactly as before.

## Backups

Nightly encrypted config backups to R2 (restic), opt-in via
`/etc/flare-runner/backup.env`: see [BACKUP.md](BACKUP.md).
