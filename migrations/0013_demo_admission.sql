-- Operator-owned deployment controls, excluded from portable domain archives.
-- A demo is standalone and invitation-only. Authentication rows, including
-- inactive or incomplete enrollments, consume capacity until operator recovery.
CREATE TABLE demo_config (
  id INTEGER PRIMARY KEY CHECK(id=1),
  account_limit INTEGER NOT NULL CHECK(account_limit=10),
  owner_invite_id TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL UNIQUE,
  owner_email TEXT NOT NULL CHECK(owner_email=lower(trim(owner_email))),
  bootstrap_request_hash TEXT CHECK(bootstrap_request_hash IS NULL OR length(bootstrap_request_hash)=64),
  activated_at TEXT
);

CREATE TRIGGER demo_account_cap BEFORE INSERT ON "user"
WHEN EXISTS(SELECT 1 FROM demo_config WHERE (SELECT count(*) FROM "user")>=account_limit)
BEGIN SELECT RAISE(ABORT,'demo_account_limit'); END;

CREATE TRIGGER demo_invitation_admission BEFORE INSERT ON invites
WHEN EXISTS(SELECT 1 FROM demo_config d WHERE
  ((SELECT initialized FROM site WHERE id=1)=0 AND NEW.id<>d.owner_invite_id)
  OR (NEW.claimed_by IS NULL AND
    (NEW.claim_id IS NOT NULL OR NEW.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')) AND
    (SELECT count(*) FROM "user")+(SELECT count(*) FROM invites WHERE claimed_by IS NULL
      AND (claim_id IS NOT NULL OR expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')))>=d.account_limit))
BEGIN SELECT RAISE(ABORT,'demo_invitation_limit'); END;

-- Prevent renewing an expired reservation around the insertion cap. An
-- enrollment already in progress retains its reservation past wall-clock expiry.
CREATE TRIGGER demo_invitation_renewal BEFORE UPDATE OF claimed_by,claim_id,expires_at ON invites
WHEN NEW.claimed_by IS NULL
  AND (NEW.claim_id IS NOT NULL OR NEW.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  AND (OLD.claimed_by IS NOT NULL OR (OLD.claim_id IS NULL AND OLD.expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now')))
  AND EXISTS(SELECT 1 FROM demo_config d WHERE
    (SELECT count(*) FROM "user")+(SELECT count(*) FROM invites WHERE id<>OLD.id AND claimed_by IS NULL
      AND (claim_id IS NOT NULL OR expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')))>=d.account_limit)
BEGIN SELECT RAISE(ABORT,'demo_invitation_limit'); END;
