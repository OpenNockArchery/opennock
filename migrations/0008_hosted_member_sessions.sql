-- Owner enrollment and invitation admission are distinct historical proofs.
-- Neither replaces active membership, exact provider identity or logout fences.
DROP TRIGGER hosted_session_authority;
CREATE TRIGGER hosted_session_authority BEFORE INSERT ON "session"
WHEN EXISTS(SELECT 1 FROM hosted_enrollments)
BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM hosted_identities h JOIN members m ON m.user_id=h.user_id AND m.active=1
  JOIN account a ON a.userId=h.user_id AND a.providerId='opennock-hosted' AND a.accountId=h.subject
  JOIN site s ON s.id=1 AND s.initialized=1
  WHERE h.user_id=NEW.userId AND h.device_login_identifier<>'' AND (
   EXISTS(SELECT 1 FROM hosted_enrollments e WHERE e.user_id=h.user_id AND e.site_id=s.site_id AND s.generation>=e.generation)
   OR EXISTS(SELECT 1 FROM hosted_member_admissions e WHERE e.user_id=h.user_id AND e.issuer=h.issuer AND e.subject=h.subject
    AND e.site_id=s.site_id AND s.generation>=e.generation
    AND EXISTS(SELECT 1 FROM hosted_enrollments w WHERE w.workspace_id=e.workspace_id AND w.site_id=s.site_id))
  )
 ) THEN RAISE(ABORT,'Hosted session authority unavailable') END;
END;
