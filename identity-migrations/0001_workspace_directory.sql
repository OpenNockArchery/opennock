-- Hosted control plane only. Apply to its separate directory D1 database,
-- never to a customer workspace or as part of customer export/restore.
PRAGMA foreign_keys = ON;
CREATE TABLE directory_workspaces (
 id TEXT PRIMARY KEY,
 origin TEXT NOT NULL UNIQUE,
 site_id TEXT NOT NULL UNIQUE,
 generation INTEGER NOT NULL CHECK(generation > 0),
 state TEXT NOT NULL DEFAULT 'available' CHECK(state IN ('available','reserved','active')),
 reservation_id TEXT UNIQUE,
 CHECK((state='available' AND reservation_id IS NULL) OR (state<>'available' AND reservation_id IS NOT NULL))
);
CREATE TABLE directory_enrollments (
 id TEXT PRIMARY KEY,
 issuer TEXT NOT NULL,
 subject TEXT NOT NULL,
 command_id TEXT NOT NULL,
 request_hash TEXT NOT NULL,
 workspace_id TEXT NOT NULL UNIQUE REFERENCES directory_workspaces(id),
 reservation TEXT NOT NULL,
 receipt TEXT,
 created_at TEXT NOT NULL,
 UNIQUE(issuer,subject,command_id)
);
CREATE INDEX directory_owner ON directory_enrollments(issuer,subject);
