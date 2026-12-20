# apps/server — Flare on Node (self-hosted)

Runs the unchanged Worker fetch handler on Node 22+, backed by the
platform ports in `apps/worker/src/platform.ts`. Plan tasks 7 + 10 of
moving Flare off Cloudflare.

| Port | Node implementation | Status |
|---|---|---|
| DB | `SqliteD1` (node:sqlite, WAL; migrations applied at boot) | done |
| Run queue | no-op sender (runners pull from the DB) | DB queue + DLQ in task 9 |
| Blobs (cache/artifacts/sources) | `FsBlobStore` on disk (`FLARE_BLOB_DIR`) | done |
| Cron | in-process minute tick → Worker `scheduled()` | single process only |
| Email / AI / Analytics | unset (already degrade to skip) | task 11 |
| Durable Objects / Workflows (forge) | stubbed, deferred | — |

```sh
npm run server:build                      # → apps/server/dist/server.mjs + migrations/
SECRETS_KEY=... FLARE_DB_PATH=./flare.db node apps/server/dist/server.mjs
```

Env: `PORT` (8787), `FLARE_DB_PATH` (`/var/lib/flare/flare.db`),
`FLARE_BLOB_DIR` (`/var/lib/flare/blobs`),
`PUBLIC_URL` (origin behind the proxy), `FLARE_CRON=0` to disable the
tick, plus the usual Worker secrets. `SECRETS_KEY` is required here: there
is no D1-held key fallback. `GET /healthz` answers `ok`.
