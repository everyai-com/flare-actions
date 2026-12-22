-- Seat hot path (COUNT running, top queued seat job, claim cap check,
-- stranded re-wake) filtered jobs by status with no index: every call
-- scanned the whole table (~18k rows). On 2026-12-22 that was ~700M rows
-- read in 90 minutes and D1 returned "overloaded", dropping commit
-- statuses, crashing seats and failing webhooks.
CREATE INDEX IF NOT EXISTS idx_jobs_status_priority_created ON jobs(status, priority DESC, created_at);
