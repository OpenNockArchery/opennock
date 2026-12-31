-- One-time links that let a member of a local-password workspace choose a new
-- password. Only a digest of each link is stored. These are local control
-- records like sessions: they are never exported, restored or journaled.
CREATE TABLE password_resets (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 token_hash TEXT NOT NULL UNIQUE CHECK(length(token_hash)=64),
 created_by TEXT NOT NULL,
 created_at TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 ended_at TEXT,
 end_reason TEXT CHECK(end_reason IN ('used','revoked','replaced','password-changed','access-ended')),
 ended_by TEXT,
 seen_at TEXT,
 CHECK((ended_at IS NULL)=(end_reason IS NULL))
);
-- An account never has two open links, even when two requests race.
CREATE UNIQUE INDEX password_reset_open ON password_resets(user_id) WHERE ended_at IS NULL;
CREATE INDEX password_reset_history ON password_resets(user_id,ended_at);

-- Any other password change, or losing access, closes the open link in the
-- same transaction. Regaining access later does not reopen it.
CREATE TRIGGER password_reset_password_changed AFTER UPDATE OF password ON account
WHEN NEW.password IS NOT OLD.password
BEGIN
 UPDATE password_resets SET ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),end_reason='password-changed'
  WHERE user_id=NEW.userId AND ended_at IS NULL;
END;
CREATE TRIGGER password_reset_access_ended AFTER UPDATE OF active ON members
WHEN NEW.active<>1
BEGIN
 UPDATE password_resets SET ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),end_reason='access-ended'
  WHERE user_id=NEW.user_id AND ended_at IS NULL;
END;
CREATE TRIGGER password_reset_member_removed AFTER DELETE ON members
BEGIN
 UPDATE password_resets SET ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),end_reason='access-ended'
  WHERE user_id=OLD.user_id AND ended_at IS NULL;
END;

-- The account that set up a local workspace is recorded in its first audit row.
CREATE INDEX audit_workspace_owner ON audit(generation) WHERE kind IN ('owner-initialized','demo-owner-enrolled');
