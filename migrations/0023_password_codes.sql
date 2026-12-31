-- Six-digit codes emailed to someone who forgot their password. Only a keyed
-- digest is stored. Like sessions, these rows are never exported or restored.
CREATE TABLE password_codes (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 code_hash TEXT NOT NULL CHECK(length(code_hash)=64),
 created_at TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
 ended_at TEXT,
 end_reason TEXT CHECK(end_reason IN ('used','replaced','password-changed','access-ended')),
 seen_at TEXT,
 CHECK((ended_at IS NULL)=(end_reason IS NULL))
);
CREATE UNIQUE INDEX password_code_open ON password_codes(user_id) WHERE ended_at IS NULL;
CREATE INDEX password_code_history ON password_codes(user_id,ended_at);

-- Any other password change closes the open code in the same transaction.
CREATE TRIGGER password_code_password_changed AFTER UPDATE OF password ON account
WHEN NEW.password IS NOT OLD.password
BEGIN
 UPDATE password_codes SET ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),end_reason='password-changed'
  WHERE user_id=NEW.userId AND ended_at IS NULL;
END;
-- So does losing access to this workspace.
CREATE TRIGGER password_code_access_ended AFTER UPDATE OF active ON members
WHEN NEW.active<>1
BEGIN
 UPDATE password_codes SET ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),end_reason='access-ended'
  WHERE user_id=NEW.user_id AND ended_at IS NULL;
END;
CREATE TRIGGER password_code_member_removed AFTER DELETE ON members
BEGIN
 UPDATE password_codes SET ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),end_reason='access-ended'
  WHERE user_id=OLD.user_id AND ended_at IS NULL;
END;
