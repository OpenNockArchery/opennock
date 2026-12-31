ALTER TABLE "user" ADD COLUMN hostedLogoutVersion INTEGER NOT NULL DEFAULT 0
 CHECK(typeof(hostedLogoutVersion)='integer' AND hostedLogoutVersion>=0 AND hostedLogoutVersion<9007199254740991);
CREATE TABLE hosted_logout_receipts (
 id TEXT PRIMARY KEY,
 subject TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0 AND version<9007199254740991),
 attempt_id TEXT NOT NULL,
 expires_at INTEGER NOT NULL,
 complete INTEGER NOT NULL DEFAULT 0 CHECK(complete IN (0,1))
);
CREATE INDEX hosted_logout_receipts_expiry ON hosted_logout_receipts(expires_at);
CREATE TABLE hosted_logout_capacity(id INTEGER PRIMARY KEY CHECK(id=1),entries INTEGER NOT NULL CHECK(entries>=0));
INSERT INTO hosted_logout_capacity VALUES(1,0);
CREATE TRIGGER hosted_logout_insert AFTER INSERT ON hosted_logout_receipts
 BEGIN UPDATE hosted_logout_capacity SET entries=entries+1 WHERE id=1; END;
CREATE TRIGGER hosted_logout_delete AFTER DELETE ON hosted_logout_receipts
 BEGIN UPDATE hosted_logout_capacity SET entries=entries-1 WHERE id=1; END;
