// Local analytics sink for the Node host (plan task 11): implements the
// AnalyticsSink port (Analytics Engine's writeDataPoint) as rows in a
// SQLite table, so run/job events stay queryable with plain SQL (see
// docs/ANALYTICS.md for the event shapes: index = event name, blobs and
// doubles positional). Writes are synchronous like the AE buffer and
// never throw into CI paths. Rows older than `retentionDays` prune on
// each `prune()` (the server calls it hourly).

import type { AnalyticsSink } from "../../worker/src/platform.ts";
import type { SqliteD1 } from "./sqlite.ts";

export function ensureAnalyticsTable(db: SqliteD1): void {
  db.execSync(`CREATE TABLE IF NOT EXISTS node_analytics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    event TEXT NOT NULL,
    blobs TEXT NOT NULL,
    doubles TEXT NOT NULL
  )`);
  db.execSync("CREATE INDEX IF NOT EXISTS idx_node_analytics_event_ts ON node_analytics(event, ts)");
}

export class SqliteAnalytics implements AnalyticsSink {
  private readonly db: SqliteD1;
  private readonly now: () => number;

  constructor(db: SqliteD1, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  writeDataPoint(point: { indexes?: string[]; blobs?: (string | null)[]; doubles?: number[] }): void {
    try {
      this.db
        .statement("INSERT INTO node_analytics (ts, event, blobs, doubles) VALUES (?, ?, ?, ?)")
        .run(this.now(), point.indexes?.[0] ?? "", JSON.stringify(point.blobs ?? []), JSON.stringify(point.doubles ?? []));
    } catch {
      // Analytics must never break CI (same contract as analytics.ts).
    }
  }

  prune(retentionDays = 90): number {
    const cutoff = this.now() - retentionDays * 86_400_000;
    return Number(this.db.statement("DELETE FROM node_analytics WHERE ts < ?").run(cutoff).changes);
  }
}
