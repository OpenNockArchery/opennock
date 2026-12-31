-- An export reads its files one at a time while the club stays in use. This row
-- names the snapshot it copies and bounds how much it can read. Access isn't
-- stored here. Every read checks it again.
CREATE TABLE club_exports (
 id TEXT PRIMARY KEY, site_id TEXT NOT NULL, generation INTEGER NOT NULL, revision INTEGER NOT NULL,
 actor_id TEXT NOT NULL, snapshot_at TEXT NOT NULL, file_count INTEGER NOT NULL CHECK(file_count>=0),
 reads INTEGER NOT NULL DEFAULT 0 CHECK(reads BETWEEN 0 AND file_count*3+10),
 expires_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX club_export_expiry ON club_exports(expires_at);
-- One row for each listed file that was sent. Trying a file again adds nothing.
CREATE TABLE club_export_files (
 export_id TEXT NOT NULL REFERENCES club_exports(id) ON DELETE CASCADE, file_id TEXT NOT NULL,
 PRIMARY KEY(export_id,file_id)
) WITHOUT ROWID;
-- Each file read asks whether this account keeps a hidden score. Find its own
-- assignments without reading everyone else's.
CREATE INDEX aggregate_grant_user ON aggregates(generation,collection,json_extract(body,'$.userId'))
 WHERE collection='grants' AND deleted=0;
CREATE INDEX aggregate_grant_keeper ON aggregates(generation,collection,json_extract(body,'$.keeperId'))
 WHERE collection='grants' AND deleted=0;

-- An import uploads its files one at a time to private storage. Nothing else
-- reads these keys until the import commits and its records point to them.
ALTER TABLE restore_jobs ADD COLUMN file_count INTEGER NOT NULL DEFAULT 0 CHECK(file_count BETWEEN 0 AND 5000);
ALTER TABLE restore_jobs ADD COLUMN file_bytes INTEGER NOT NULL DEFAULT 0 CHECK(file_bytes BETWEEN 0 AND 1000000000);
ALTER TABLE restore_jobs ADD COLUMN file_attempts INTEGER NOT NULL DEFAULT 0 CHECK(file_attempts BETWEEN 0 AND 15000);
CREATE TABLE restore_files (
 job_id TEXT NOT NULL REFERENCES restore_jobs(id) ON DELETE CASCADE,
 id TEXT NOT NULL, hash TEXT NOT NULL CHECK(length(hash)=64),
 bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 10000000), mime_type TEXT NOT NULL,
 -- Set only for a card copy whose pixels were checked at this size.
 width INTEGER, height INTEGER,
 object_key TEXT NOT NULL UNIQUE, received INTEGER NOT NULL DEFAULT 0 CHECK(received IN (0,1)),
 PRIMARY KEY(job_id,id)
) WITHOUT ROWID;
CREATE TRIGGER restore_file_totals AFTER INSERT ON restore_files
BEGIN
 UPDATE restore_jobs SET file_count=file_count+1,file_bytes=file_bytes+NEW.bytes WHERE id=NEW.job_id;
END;
CREATE TRIGGER restore_file_identity_immutable
BEFORE UPDATE OF job_id,id,hash,bytes,mime_type,width,height,object_key ON restore_files
BEGIN SELECT RAISE(ABORT,'Uploaded file identity is immutable'); END;

-- Whatever ends an unfinished upload also queues its stored files for deletion.
-- A finished import has a receipt, and its files now belong to the club.
CREATE TABLE restore_discards (
 object_key TEXT PRIMARY KEY, job_id TEXT NOT NULL, discarded_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX restore_discard_age ON restore_discards(discarded_at);
CREATE TRIGGER restore_job_files_discarded BEFORE DELETE ON restore_jobs WHEN OLD.receipt IS NULL
BEGIN
 INSERT OR IGNORE INTO restore_discards(object_key,job_id,discarded_at)
  SELECT object_key,OLD.id,strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM restore_files WHERE job_id=OLD.id;
END;
