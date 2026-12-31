-- Current ownership is distinct from immutable initial enrollment history.
CREATE TABLE directory_owners (
 workspace_id TEXT PRIMARY KEY REFERENCES directory_workspaces(id),
 issuer TEXT NOT NULL,
 subject TEXT NOT NULL,
 user_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(typeof(version)='integer' AND version>0 AND version<=9007199254740991),
 updated_at TEXT NOT NULL
);
CREATE INDEX directory_current_owner ON directory_owners(issuer,subject);
INSERT INTO directory_owners(workspace_id,issuer,subject,user_id,version,updated_at)
 SELECT workspace_id,issuer,subject,json_extract(reservation,'$.userId'),1,json_extract(receipt,'$.activatedAt')
 FROM directory_enrollments WHERE receipt IS NOT NULL;
CREATE TRIGGER directory_initial_owner AFTER UPDATE OF receipt ON directory_enrollments
WHEN OLD.receipt IS NULL AND NEW.receipt IS NOT NULL
BEGIN
 INSERT INTO directory_owners(workspace_id,issuer,subject,user_id,version,updated_at)
 VALUES(NEW.workspace_id,NEW.issuer,NEW.subject,json_extract(NEW.reservation,'$.userId'),1,json_extract(NEW.receipt,'$.activatedAt'));
END;
CREATE INDEX directory_pending_initial_owner ON directory_enrollments(issuer,subject) WHERE receipt IS NULL;
CREATE TABLE directory_ownership_transfers (
 id TEXT PRIMARY KEY,
 command_id TEXT NOT NULL,
 issuer TEXT NOT NULL,
 from_subject TEXT NOT NULL,
 from_user_id TEXT NOT NULL,
 to_subject TEXT NOT NULL,
 to_user_id TEXT NOT NULL,
 workspace_id TEXT NOT NULL REFERENCES directory_workspaces(id),
 owner_version INTEGER NOT NULL,
 request_hash TEXT NOT NULL,
 reservation TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('reserved','transferred','cancelled')),
 outcome TEXT,
 created_at TEXT NOT NULL,
 UNIQUE(issuer,from_subject,command_id),
 CHECK((status='reserved' AND outcome IS NULL) OR (status<>'reserved' AND outcome IS NOT NULL))
);
CREATE UNIQUE INDEX directory_one_pending_transfer ON directory_ownership_transfers(workspace_id) WHERE status='reserved';
CREATE INDEX directory_incoming_ownership ON directory_ownership_transfers(issuer,to_subject) WHERE status='reserved';
CREATE INDEX directory_outgoing_ownership ON directory_ownership_transfers(issuer,from_subject,created_at,id);
CREATE TABLE directory_ownership_capacity (
 scope TEXT NOT NULL,
 identity TEXT NOT NULL,
 entries INTEGER NOT NULL CHECK(entries>=0),
 PRIMARY KEY(scope,identity)
);
INSERT INTO directory_ownership_capacity VALUES('global','',0);
CREATE TRIGGER directory_ownership_insert AFTER INSERT ON directory_ownership_transfers
BEGIN
 UPDATE directory_ownership_capacity SET entries=entries+1 WHERE scope='global' AND identity='';
 INSERT INTO directory_ownership_capacity(scope,identity,entries) VALUES('workspace',NEW.workspace_id,1)
  ON CONFLICT(scope,identity) DO UPDATE SET entries=entries+1;
END;
CREATE TRIGGER directory_ownership_immutable BEFORE UPDATE ON directory_ownership_transfers
WHEN NEW.id IS NOT OLD.id OR NEW.command_id IS NOT OLD.command_id OR NEW.issuer IS NOT OLD.issuer
 OR NEW.from_subject IS NOT OLD.from_subject OR NEW.from_user_id IS NOT OLD.from_user_id
 OR NEW.to_subject IS NOT OLD.to_subject OR NEW.to_user_id IS NOT OLD.to_user_id
 OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.owner_version IS NOT OLD.owner_version
 OR NEW.request_hash IS NOT OLD.request_hash OR NEW.reservation IS NOT OLD.reservation OR NEW.created_at IS NOT OLD.created_at
 OR OLD.status<>'reserved' OR NEW.status NOT IN ('transferred','cancelled')
BEGIN SELECT RAISE(ABORT,'Ownership reservation history is immutable'); END;
CREATE TRIGGER directory_ownership_retained BEFORE DELETE ON directory_ownership_transfers
BEGIN SELECT RAISE(ABORT,'Ownership reservation history must be retained'); END;
