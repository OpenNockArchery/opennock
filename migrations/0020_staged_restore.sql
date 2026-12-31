-- Uploads are never visible to snapshots, exports, score readers or the journal.
CREATE TABLE restore_jobs (
 id TEXT PRIMARY KEY, site_id TEXT NOT NULL, generation INTEGER NOT NULL, revision INTEGER NOT NULL,
 actor_id TEXT NOT NULL, checksum TEXT NOT NULL, expires_at TEXT NOT NULL,
 next_part INTEGER NOT NULL DEFAULT 0 CHECK(next_part BETWEEN 0 AND 128),
 page_count INTEGER NOT NULL DEFAULT 0 CHECK(page_count BETWEEN 0 AND 384),
 row_count INTEGER NOT NULL DEFAULT 0 CHECK(row_count BETWEEN 0 AND 100000),
 byte_count INTEGER NOT NULL DEFAULT 0 CHECK(byte_count BETWEEN 0 AND 90000000),
 last_kind INTEGER NOT NULL DEFAULT 0, attempt TEXT, receipt TEXT
);
CREATE UNIQUE INDEX restore_in_progress ON restore_jobs(site_id) WHERE receipt IS NULL;
CREATE TABLE restore_pages (
 job_id TEXT NOT NULL REFERENCES restore_jobs(id) ON DELETE CASCADE,
 part INTEGER NOT NULL, slot INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('journal','audit','operations')),
 part_hash TEXT NOT NULL, payload TEXT NOT NULL CHECK(length(CAST(payload AS BLOB)) <= 1500000),
 PRIMARY KEY(job_id,part,slot)
) WITHOUT ROWID;
