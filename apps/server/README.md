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
| AI (triage/heal) | off (Workers AI was removed; both skip) | off by default |
| Durable Objects / Workflows (forge) | stubbed, deferred | — |

```sh
npm run server:build                      # → apps/server/dist/server.mjs + migrations/
SECRETS_KEY=... FLARE_DB_PATH=./flare.db node apps/server/dist/server.mjs
```

Env: `PORT` (8787), `FLARE_DB_PATH` (`/var/lib/flare/flare.db`),
`FLARE_BLOB_DIR` (`/var/lib/flare/blobs`), `SMTP_HOST` / `SMTP_PORT` (587) /
`SMTP_USER` / `SMTP_PASS` / `SMTP_SECURE=1` (465) for notification email,
`PUBLIC_URL` (origin behind the proxy), `FLARE_CRON=0` to disable the
tick, plus the usual Worker secrets. `SECRETS_KEY` is required here: there
is no D1-held key fallback. `GET /healthz` answers `ok`.
