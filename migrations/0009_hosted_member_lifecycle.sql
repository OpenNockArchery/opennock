-- Local membership changes invalidate both existing sessions and OAuth flows
-- begun before the change. This clock is separate from issuer logout history.
CREATE TABLE hosted_membership_clock (
 id INTEGER PRIMARY KEY CHECK(id=1),
 epoch INTEGER NOT NULL CHECK(typeof(epoch)='integer' AND epoch>=0 AND epoch<=9007199254740991)
);
INSERT INTO hosted_membership_clock(id,epoch) VALUES(1,0);
ALTER TABLE members ADD COLUMN hosted_epoch INTEGER NOT NULL DEFAULT 0
 CHECK(typeof(hosted_epoch)='integer' AND hosted_epoch>=0 AND hosted_epoch<=9007199254740991);
ALTER TABLE "session" ADD COLUMN hostedMembershipEpoch INTEGER;
ALTER TABLE "session" ADD COLUMN hostedGeneration INTEGER;
CREATE TRIGGER hosted_clock_monotonic BEFORE UPDATE OF epoch ON hosted_membership_clock
WHEN NEW.epoch<OLD.epoch BEGIN SELECT RAISE(ABORT,'Membership clock cannot move backwards'); END;
CREATE TRIGGER hosted_member_epoch_monotonic BEFORE UPDATE OF hosted_epoch ON members
WHEN NEW.hosted_epoch<OLD.hosted_epoch OR NEW.hosted_epoch>(SELECT epoch FROM hosted_membership_clock WHERE id=1)
BEGIN SELECT RAISE(ABORT,'Invalid membership epoch'); END;
CREATE TRIGGER hosted_member_epoch_insert BEFORE INSERT ON members
WHEN NEW.hosted_epoch>(SELECT epoch FROM hosted_membership_clock WHERE id=1)
BEGIN SELECT RAISE(ABORT,'Invalid membership epoch'); END;
-- A deployment cannot retain sessions that predate this local authority proof.
DELETE FROM "session" WHERE EXISTS(SELECT 1 FROM hosted_enrollments);
CREATE TRIGGER hosted_session_membership BEFORE INSERT ON "session"
WHEN EXISTS(SELECT 1 FROM hosted_enrollments)
BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM members m JOIN site s ON s.id=1 AND s.initialized=1
  WHERE m.user_id=NEW.userId AND m.active=1
   AND typeof(NEW.hostedMembershipEpoch)='integer' AND NEW.hostedMembershipEpoch=m.hosted_epoch
   AND typeof(NEW.hostedGeneration)='integer' AND NEW.hostedGeneration=s.generation
 ) THEN RAISE(ABORT,'Hosted membership changed') END;
END;
-- Historical receipts are not permission grants. Their bounded command IDs
-- make a lost response replayable without repeating a membership mutation.
CREATE TABLE hosted_member_commands (
 command_id TEXT PRIMARY KEY,
 actor_id TEXT NOT NULL REFERENCES "user"(id),
 target_id TEXT NOT NULL REFERENCES "user"(id),
 action TEXT NOT NULL CHECK(action IN ('roles','remove','restore','transfer')),
 generation INTEGER NOT NULL CHECK(generation>0),
 request_hash TEXT NOT NULL,
 receipt TEXT NOT NULL,
 mutation_id TEXT NOT NULL UNIQUE REFERENCES mutations(id),
 created_at TEXT NOT NULL
);
CREATE INDEX hosted_member_commands_target ON hosted_member_commands(target_id,created_at);
CREATE TRIGGER hosted_member_commands_immutable BEFORE UPDATE ON hosted_member_commands
BEGIN SELECT RAISE(ABORT,'Membership receipts are immutable'); END;
-- A transfer and its cancellation compete for this one immutable outcome.
-- Directory ownership/quota updates are a separate recoverable transaction;
-- original enrollment records remain untouched on both sides.
CREATE TABLE hosted_owner_transfers (
 reservation_id TEXT PRIMARY KEY,
 command_id TEXT NOT NULL UNIQUE,
 reservation_hash TEXT NOT NULL,
 workspace_id TEXT NOT NULL,
 site_id TEXT NOT NULL,
 generation INTEGER NOT NULL CHECK(generation>0),
 from_user_id TEXT NOT NULL REFERENCES "user"(id),
 to_user_id TEXT NOT NULL REFERENCES "user"(id),
 outcome TEXT NOT NULL CHECK(outcome IN ('transferred','cancelled')),
 receipt TEXT NOT NULL,
 mutation_id TEXT NOT NULL UNIQUE REFERENCES mutations(id),
 created_at TEXT NOT NULL
);
CREATE TRIGGER hosted_owner_transfers_immutable BEFORE UPDATE ON hosted_owner_transfers
BEGIN SELECT RAISE(ABORT,'Ownership outcomes are immutable'); END;
