-- Ephemeral abuse counters are workspace-local, not exported product records.
CREATE TABLE auth_admission (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL CHECK(count > 0),
  expires_at INTEGER NOT NULL
);
CREATE INDEX auth_admission_expiry ON auth_admission(expires_at);
-- The old per-email counters had no retention; new sign-ins use auth_admission.
DELETE FROM rate_limits WHERE key LIKE 'login:%';
