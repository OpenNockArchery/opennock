ALTER TABLE "session" ADD COLUMN hostedLogoutVersion INTEGER;
CREATE TABLE hosted_logout_fences (
 issuer TEXT NOT NULL,
 subject TEXT NOT NULL,
 minimum_version INTEGER NOT NULL CHECK(typeof(minimum_version)='integer' AND minimum_version>=0 AND minimum_version<9007199254740991),
 PRIMARY KEY(issuer,subject)
);
-- Existing hosted leases predate the signed version contract; they must renew.
-- This does not touch local-account sessions or encrypted browser records.
DELETE FROM "session" WHERE userId IN (SELECT user_id FROM hosted_identities);
CREATE TRIGGER hosted_session_revocation BEFORE INSERT ON "session"
WHEN EXISTS(SELECT 1 FROM hosted_enrollments)
BEGIN
 SELECT CASE WHEN typeof(NEW.hostedLogoutVersion)<>'integer' OR NEW.hostedLogoutVersion<0
  OR NEW.hostedLogoutVersion>=9007199254740991 OR EXISTS(
   SELECT 1 FROM hosted_identities h JOIN hosted_logout_fences f ON f.issuer=h.issuer AND f.subject=h.subject
   WHERE h.user_id=NEW.userId AND NEW.hostedLogoutVersion<f.minimum_version
  ) THEN RAISE(ABORT,'Hosted session has been revoked') END;
END;
