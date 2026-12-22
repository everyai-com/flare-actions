# Self-hosted server deploys

> Provenance: agent-drafted. The deploy drill below was run on 2026-12-20
> in a sandbox with Docker 29.8 / Compose 5.6: `:latest` refused, a good
> image deployed and answered `/v1/runs`, a crashing image failed the
> health gate and was rolled back automatically, the server container had
> no `/var/run/docker.sock`, and through the proxy `--privileged` and
> `docker ps` were refused while a seat-shaped run succeeded. Not yet run
> on the VM.

Flow: the `server-image` workflow (`deploy/server/server-image.workflow.yml`;
a person copies it to `.github/workflows/`) builds `ghcr.io/<repo>/server:<sha>` on every
main push, smoke-tests `/healthz`, pushes it. Deploying is a manual dispatch
(`deploy: true`) that SSHes to the VM and runs `flare-deploy <image>`.

`deploy.sh` (install as `/usr/local/bin/flare-deploy`):

- refuses `:latest` and untagged images;
- `docker compose up -d` with `FLARE_IMAGE` pinned, then polls `/healthz`
  for 60 s;
- on failure, re-activates the previous image and exits 1;
- `flare-deploy rollback` / `flare-deploy status` for humans.

## Seats and Docker

The server never mounts the Docker socket. Seats reach Docker through the
`docker-proxy` service (`apps/server/src/docker-proxy.ts`), the only
container with the socket, on an internal network that is not published.
It allows only the seat lifecycle (create, start, stop, kill, wait,
inspect, exec, delete) on containers labelled `flare.seat=1` of
`FLARE_SEAT_IMAGE`, and every create must carry no-new-privileges plus
memory and pids limits. It refuses privileged mode, bind/volume mounts,
devices, added capabilities, host network/PID/IPC/UTS namespaces,
unconfined profiles, other images, and everything else in the API
(list, volumes, networks, build, attach, system).

## One-time VM setup (person)

1. Clone the repo to `/opt/flare`, install `deploy/server/deploy.sh` as
   `/usr/local/bin/flare-deploy`, create `/var/lib/flare` owned by 1000.
2. `/etc/flare/env` (0600): `SECRETS_KEY`, `PUBLIC_URL`, GitHub App
   secrets, `FLARE_SEAT_IMAGE` (pinned), optional `SMTP_*`.
3. GitHub repo secrets for the deploy job: `FLARE_VM_HOST`,
   `FLARE_VM_USER`, `FLARE_VM_SSH_KEY`, `FLARE_VM_KNOWN_HOSTS`, and a
   `production` environment (add required reviewers there).
4. Caddy in front of `127.0.0.1:8787`, including `/git` (forge git
   smart HTTP): it is exposed publicly, and every request needs a login
   (a forge token); there is no anonymous read.
