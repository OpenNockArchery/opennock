-- Historical subject/workspace navigation and revocation index. A row is not
-- an active membership or permission; it is reserved before workspace admission.
CREATE TABLE directory_memberships (
 issuer TEXT NOT NULL,
 subject TEXT NOT NULL,
 workspace_id TEXT NOT NULL REFERENCES directory_workspaces(id),
 site_id TEXT NOT NULL,
 origin TEXT NOT NULL,
 user_id TEXT NOT NULL,
 created_at TEXT NOT NULL,
 PRIMARY KEY(issuer,subject,workspace_id),
 UNIQUE(workspace_id,user_id)
);
CREATE INDEX directory_memberships_workspace ON directory_memberships(workspace_id);
-- Constant-time capacity admission. Keep historical indexes after removal so
-- interrupted logout sweeps and uncertain invitation receipts remain recoverable.
CREATE TABLE directory_membership_capacity (
 scope TEXT NOT NULL,
 identity TEXT NOT NULL,
 entries INTEGER NOT NULL CHECK(entries>=0),
 PRIMARY KEY(scope,identity)
);
INSERT INTO directory_membership_capacity VALUES('global','',0);
CREATE TRIGGER directory_membership_insert AFTER INSERT ON directory_memberships
BEGIN
 UPDATE directory_membership_capacity SET entries=entries+1 WHERE scope='global' AND identity='';
 INSERT INTO directory_membership_capacity(scope,identity,entries) VALUES('workspace',NEW.workspace_id,1)
  ON CONFLICT(scope,identity) DO UPDATE SET entries=entries+1;
 INSERT INTO directory_membership_capacity(scope,identity,entries) VALUES('subject',json_array(NEW.issuer,NEW.subject),1)
  ON CONFLICT(scope,identity) DO UPDATE SET entries=entries+1;
END;
CREATE TRIGGER directory_membership_delete AFTER DELETE ON directory_memberships
BEGIN
 UPDATE directory_membership_capacity SET entries=entries-1 WHERE scope='global' AND identity='';
 UPDATE directory_membership_capacity SET entries=entries-1 WHERE scope='workspace' AND identity=OLD.workspace_id;
 UPDATE directory_membership_capacity SET entries=entries-1 WHERE scope='subject' AND identity=json_array(OLD.issuer,OLD.subject);
 DELETE FROM directory_membership_capacity WHERE scope<>'global' AND entries=0;
END;
CREATE TRIGGER directory_membership_immutable BEFORE UPDATE ON directory_memberships
BEGIN SELECT RAISE(ABORT,'Hosted membership index is immutable'); END;
