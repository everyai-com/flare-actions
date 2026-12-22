# VM config backups

> Provenance: agent-drafted. Backup → snapshots → verify 100% → restore →
> `diff -r` against the source was run with restic 0.18.1 against a local
> repository (2026-12-20); the R2 path has not yet been run on the VM.

`flare-backup` (installed from `flare-backup.sh`) snapshots the runner VM's
config nightly at 03:30 (`flare-backup.timer`, `Persistent=true`, so a missed
night runs at boot) into restic on R2:

    s3:https://<account>.r2.cloudflarestorage.com/flare-actions-cache/vm-backups/<host>

restic encrypts everything client-side (AES-256), so `.env` and the runner
token never reach R2 in plaintext.

| Backed up | Why |
|---|---|
| `/etc/flare-runner/` | runner.env, backup.env, restic.pass |
| `/etc/systemd/system/flare-*`, `/usr/local/bin/flare-*` | units + scripts |
| `~dev/flare-actions/.env` | FLARE_ACTIONS_URL + RUNNER_TOKEN |
| `/etc/ufw/`, `/etc/ssh/sshd_config{,.d}` | firewall, SSH hardening |
| `/etc/fail2ban/jail.local`, `/etc/fail2ban/jail.d/` | fail2ban |

Retention: 14 daily, 8 weekly, 12 monthly. Each run ends with
`restic check --read-data-subset 5%` (a read-back of 5% of the data), so a
broken repo fails the unit (`systemctl status flare-backup`).

## Enable

1. Create an R2 API token (Object Read & Write) scoped to the
   `flare-actions-cache` bucket.
2. `sudo apt install restic`
3. `sudo install -m 600 deploy/vm/backup.env.example /etc/flare-runner/backup.env`
   and fill in the account id + keys.
4. `sudo sh -c 'openssl rand -base64 32 > /etc/flare-runner/restic.pass && chmod 600 /etc/flare-runner/restic.pass'`
   — **store a copy off the VM** (password manager). Without it the backups
   cannot be decrypted.
5. Re-run `sudo deploy/vm/install.sh` (enables the timer once backup.env
   exists), then `sudo flare-backup backup` once by hand.

## Restore

On the old VM or a fresh Ubuntu 24.04 box:

    sudo apt install -y restic
    # recreate /etc/flare-runner/backup.env + restic.pass from your password manager
    sudo flare-backup snapshots                  # or: sudo FLARE_BACKUP_HOST=<old-host> ...
    sudo flare-backup restore /root/flare-restore  # latest; add a snapshot id for an older one

Restores never write in place: files land under the target with their
absolute paths, e.g. `/root/flare-restore/etc/flare-runner/runner.env`.
Review, then copy back:

    R=/root/flare-restore
    sudo cp -a $R/etc/flare-runner/. /etc/flare-runner/
    sudo cp -a $R/home/dev/flare-actions/.env ~dev/flare-actions/.env
    sudo cp -a $R/etc/ufw/. /etc/ufw/ && sudo ufw reload
    sudo cp -a $R/etc/ssh/sshd_config* /etc/ssh/ && sudo sshd -t && sudo systemctl reload ssh
    sudo cp -a $R/etc/fail2ban/jail.* /etc/fail2ban/ && sudo systemctl restart fail2ban
    sudo deploy/vm/install.sh   # reinstalls units/scripts from the repo, restarts seats

Keep an SSH session open while reloading sshd/ufw. On a new host the snapshot
host name differs: set `FLARE_BACKUP_HOST=<old-host>` to read the old repo,
then unset it so the new VM backs up to its own path.

## Check

    sudo flare-backup verify 100   # full read-back
    journalctl -u flare-backup -n 50

## Self-hosted control plane (apps/server)

> Provenance: agent-drafted. Both paths were drilled on 2026-12-20 in a
> sandbox: `flare-backup backup` → `restore` with restic 0.18.1 on a local
> repo (git repos + a staged forge SQLite copy read back intact), and
> Litestream 0.3.13 `replicate` → `restore` against a file replica (a row
> written after replication started was present). The R2 paths have not
> yet been run on the VM.

| Data (`/var/lib/flare`) | Backed up by | RPO |
|---|---|---|
| `flare.db` (runs, jobs, tokens, settings, queues, workflows) | Litestream sidecar → `flare-actions-cache/litestream/<host>/flare.db` | ~1 s |
| `git/` (forge Artifacts repos) | `flare-backup` (restic, nightly) | 24 h |
| `forge/coordinator/*.sqlite` | `flare-backup`, copied with SQLite's online backup first (`sqlite3` must be installed) | 24 h |
| `/etc/flare/env` (server secrets) | `flare-backup` (restic, encrypted) | 24 h |
| `blobs/` (cache, artifacts, sources) | not backed up: regenerable, pruned at 90 days | — |

The forge coordinator index also rebuilds itself from `flare.db` (hydrate),
so its backup only shortens recovery.

Both use the one R2 token in `/etc/flare-runner/backup.env`; Litestream
reads it through `env_file` in `apps/server/compose.yaml`.

### Restore drill (monthly)

```sh
docker compose -f apps/server/compose.yaml stop flare litestream
sudo mv /var/lib/flare/flare.db /var/lib/flare/flare.db.bad
docker compose -f apps/server/compose.yaml run --rm litestream \
  restore -if-replica-exists /data/flare.db
sudo flare-backup restore /tmp/flare-restore     # git/, forge copies, env
sudo rsync -a /tmp/flare-restore/var/lib/flare/git/ /var/lib/flare/git/
docker compose -f apps/server/compose.yaml up -d
curl -fsS http://127.0.0.1:8787/healthz
```
