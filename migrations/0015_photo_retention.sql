-- Bounded maintenance scans resume independently of scoring transactions.
CREATE TABLE maintenance_cursors (
 task TEXT PRIMARY KEY, generation INTEGER NOT NULL, cursor TEXT NOT NULL DEFAULT '',
 last_run_at TEXT, last_error_at TEXT, checked INTEGER NOT NULL DEFAULT 0,
 deleted INTEGER NOT NULL DEFAULT 0, held INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX photo_retention_scan ON aggregates(generation,id)
 WHERE collection='evidence' AND deleted=0 AND json_extract(body,'$.kind')='photo'
 AND json_extract(body,'$.deletion.deletedAt') IS NULL;

-- A deletion decision must never be reversed by a later review, stale client,
-- or generic update. Only confirmation of physical deletion may follow it.
CREATE TRIGGER photo_deletion_is_irreversible BEFORE UPDATE ON aggregates
 WHEN OLD.collection='evidence' AND json_extract(OLD.body,'$.deletion') IS NOT NULL
 AND (NEW.deleted<>OLD.deleted OR NEW.body<>OLD.body AND (
   json_remove(NEW.body,'$.deletion.deletedAt')<>json_remove(OLD.body,'$.deletion.deletedAt')
   OR json_extract(OLD.body,'$.deletion.deletedAt') IS NOT NULL
   OR json_type(NEW.body,'$.deletion.deletedAt')<>'text'
 ))
 BEGIN SELECT RAISE(ABORT,'Photo deletion cannot be reversed'); END;
CREATE TRIGGER photo_deletion_history_is_retained BEFORE DELETE ON aggregates
 WHEN OLD.collection='evidence' AND json_extract(OLD.body,'$.deletion') IS NOT NULL
 BEGIN SELECT RAISE(ABORT,'Photo deletion history is retained'); END;
