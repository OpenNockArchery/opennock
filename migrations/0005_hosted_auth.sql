-- A provider subject identifies one local account. Never repair duplicates by
-- choosing an email match: a conflicting migration must fail visibly.
CREATE UNIQUE INDEX account_provider_identity ON account(providerId,accountId);
ALTER TABLE hosted_identities ADD COLUMN device_login_identifier TEXT NOT NULL DEFAULT '';
UPDATE hosted_identities SET device_login_identifier=(SELECT lower(trim(email)) FROM "user" WHERE id=user_id);
CREATE TRIGGER hosted_device_identity_initial AFTER INSERT ON hosted_identities
WHEN NEW.device_login_identifier=''
BEGIN
 UPDATE hosted_identities SET device_login_identifier=(SELECT lower(trim(email)) FROM "user" WHERE id=NEW.user_id)
 WHERE issuer=NEW.issuer AND subject=NEW.subject;
END;
CREATE TRIGGER hosted_device_identity_immutable BEFORE UPDATE OF device_login_identifier ON hosted_identities
WHEN OLD.device_login_identifier<>'' AND NEW.device_login_identifier<>OLD.device_login_identifier
BEGIN SELECT RAISE(ABORT,'Hosted device identity is immutable'); END;

-- Callback checks and INSERT are separate library operations. Recheck current
-- local authority at the actual session write, including revocation races.
-- Restores retain this binding while incrementing site.generation.
CREATE TRIGGER hosted_session_authority BEFORE INSERT ON "session"
WHEN EXISTS(SELECT 1 FROM hosted_enrollments)
BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM hosted_identities h JOIN members m ON m.user_id=h.user_id AND m.active=1
  JOIN account a ON a.userId=h.user_id AND a.providerId='opennock-hosted' AND a.accountId=h.subject
  JOIN hosted_enrollments e ON e.user_id=h.user_id
  JOIN site s ON s.id=1 AND s.initialized=1 AND s.site_id=e.site_id AND s.generation>=e.generation
  WHERE h.user_id=NEW.userId AND h.device_login_identifier<>''
 ) THEN RAISE(ABORT,'Hosted session authority unavailable') END;
END;
