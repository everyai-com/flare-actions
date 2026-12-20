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
