# Flare runner on a Linux VM

> Provenance: agent-drafted. Verified on the Hostinger VM (Ubuntu 24.04, 2 vCPU / 8 GB) on 2026-12-20 by dispatching a run and reading its GitHub commit statuses.

1. Host: key-only SSH, ufw, fail2ban, unattended-upgrades, Docker; the runner user is in the `docker` group.
2. `git clone https://github.com/everyai-com/flare-actions ~/flare-actions && cd ~/flare-actions && npm ci`
3. Put `FLARE_ACTIONS_URL` and `RUNNER_TOKEN` in `~/flare-actions/.env` (`chmod 600`).
4. `sudo cp deploy/vm/flare-runner@.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now flare-runner@1`
5. `journalctl -u flare-runner@1 -f`

`FLARE_DEFAULT_CONTAINER` runs every step of a job without its own `container:` in a fresh `docker run --rm` container with the checkout mounted at `/work`. `FLARE_CONTAINER_ARGS` adds `docker run` flags (user, memory, CPU, pids limits). Only job env and `FLARE_*` vars cross into the container, never the runner token.
