-- Durable upload intents let an exact command resume after an uncertain R2
-- write or D1 reply without allocating another evidence identity.
CREATE TABLE evidence_uploads (
  command_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  evidence_id TEXT NOT NULL UNIQUE,
  object_key TEXT NOT NULL UNIQUE,
  evidence_body TEXT NOT NULL CHECK(length(CAST(evidence_body AS BLOB))<=65536),
  status TEXT NOT NULL CHECK(status IN ('pending','received')),
  receipt TEXT,
  created_at TEXT NOT NULL,
  CHECK((status='pending' AND receipt IS NULL) OR (status='received' AND receipt IS NOT NULL))
);
CREATE INDEX evidence_upload_scope ON evidence_uploads(site_id,generation,actor_id,status);
CREATE TRIGGER evidence_upload_identity_immutable
BEFORE UPDATE OF command_id,site_id,generation,actor_id,request_hash,evidence_id,object_key,evidence_body,created_at ON evidence_uploads
BEGIN SELECT RAISE(ABORT,'Evidence upload identity is immutable'); END;
CREATE TRIGGER evidence_upload_status_monotonic
BEFORE UPDATE OF status,receipt ON evidence_uploads
WHEN OLD.status='received' AND (NEW.status<>'received' OR NEW.receipt<>OLD.receipt)
BEGIN SELECT RAISE(ABORT,'Received evidence upload receipts are immutable'); END;
