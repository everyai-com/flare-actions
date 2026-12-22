# apps/server — Flare on Node (self-hosted)

Runs the unchanged Worker fetch handler on Node 22+, backed by the
platform ports in `apps/worker/src/platform.ts`. Plan tasks 7 + 10 of
moving Flare off Cloudflare.

| Port | Node implementation | Status |
|---|---|---|
| DB | `SqliteD1` (node:sqlite, WAL; migrations applied at boot) | done |
| Run queue | `DbQueue` (`node_queue` + `node_queue_dlq`; batch 10, 3 retries) | done |
| Blobs (cache/artifacts/sources) | `FsBlobStore` on disk (`FLARE_BLOB_DIR`) | done |
| Cron | minute tick → Worker `scheduled()`, gated by a DB `cron` lease | multi-process safe |
| Lock (`LockManager`) | `KeyedMutex`, in-process per-key | ready; forge DOs still deferred |
| Email | SMTP via nodemailer when `SMTP_HOST` is set (any provider) | done |
| Analytics | `node_analytics` table, 90-day prune | done |
| Seats (managed executor) | `SeatPool`: one resource-limited Docker container per job via `runSeatJob` | `FLARE_SEAT_IMAGE` (pinned) + `FLARE_SEATS` |
| AI (triage/heal) | off (Workers AI was removed; both skip) | off by default |
| Forge coordinator (RepoCoordinator DO) | `ForgeRuntime`: `RepoCoordinatorCore` per repo, SQLite file each, persisted timer alarms, per-repo lock | done (F1) |
| Forge live feed (ForgeFeed DO) | `NodeForgeFeed` over `ws`, ticketed upgrade | done (F1) |
| Artifacts git namespace | `GitArtifacts`: bare repos (git CLI) + hash-only repo tokens; smart HTTP at `/git/<ns>/<repo>.git`, auth always required; pushes → `cf.artifacts.repo.pushed` on the run queue | done (F2) |
| Workflows (forge push, trains) | `DurableWorkflows`: instances + per-step results in SQLite, retries/backoff/timeouts, durable `step.sleep` via the queue; same `runTrainWorkflow` / `runForgePushWorkflow` bodies | done (F3) |

```sh
npm run server:build                      # → apps/server/dist/server.mjs + migrations/
SECRETS_KEY=... FLARE_DB_PATH=./flare.db node apps/server/dist/server.mjs
```

Env: `PORT` (8787), `FLARE_DB_PATH` (`/var/lib/flare/flare.db`),
`FLARE_BLOB_DIR` (`/var/lib/flare/blobs`), `FLARE_FORGE_DIR` (next to the DB), `FLARE_GIT_DIR` (next to the DB), `ARTIFACTS_NAMESPACE` (`flare`), `SMTP_HOST` / `SMTP_PORT` (587) /
`SMTP_USER` / `SMTP_PASS` / `SMTP_SECURE=1` (465) for notification email,
`PUBLIC_URL` (origin behind the proxy), `FLARE_CRON=0` to disable the
tick, plus the usual Worker secrets. `SECRETS_KEY` is required here: there
is no D1-held key fallback. `GET /healthz` answers `ok`.

Seats: `FLARE_SEAT_IMAGE` (pinned tag/digest; e.g. built from
`apps/seats/Dockerfile`), `FLARE_SEATS` slots (default 2), per-container
`FLARE_SEAT_CPUS` (2), `FLARE_SEAT_MEMORY` (6g), `FLARE_SEAT_PIDS` (4096),
`FLARE_SEAT_RUNTIME=runsc` for gVisor. The server needs the Docker CLI and
daemon access; job containers never get the socket. Not yet off
Cloudflare: snapshots, retain-on-failure SSH, Artifacts mirrors, browser
checks. Real-Docker e2e: `FLARE_SEAT_E2E_IMAGE=<img> npx vitest run
apps/server/src/seats.docker.test.ts`.
