-- Temporary practice is private per account. No Person, Entry, Grant, official
-- score or journal entry is created. The session owns its revocable links.
CREATE TABLE quick_practices (
 generation INTEGER NOT NULL, owner TEXT NOT NULL, id TEXT NOT NULL,
 expires INTEGER NOT NULL, updated INTEGER NOT NULL, version INTEGER NOT NULL,
 finished INTEGER NOT NULL, body TEXT NOT NULL,
 PRIMARY KEY(generation,owner,id)
);
CREATE INDEX quick_expiry ON quick_practices(expires);
CREATE INDEX quick_library ON quick_practices(generation,owner,updated DESC);
CREATE TABLE quick_links (
 generation INTEGER NOT NULL, owner TEXT NOT NULL, practice TEXT NOT NULL,
 guest TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
 PRIMARY KEY(generation,owner,practice,guest),
 FOREIGN KEY(generation,owner,practice) REFERENCES quick_practices(generation,owner,id) ON DELETE CASCADE
);
-- Only the accepted individual's scorecard survives temporary session expiry.
-- Source identity remains unique even when a link is redeemed concurrently.
CREATE TABLE personal_practice_cards (
 generation INTEGER NOT NULL, owner TEXT NOT NULL, practice TEXT NOT NULL,
 guest TEXT NOT NULL, recipient TEXT NOT NULL, person TEXT, claimed INTEGER NOT NULL,
 id TEXT NOT NULL UNIQUE, card TEXT NOT NULL,
 PRIMARY KEY(generation,owner,practice,guest)
);
CREATE INDEX personal_cards_by_recipient ON personal_practice_cards(generation,recipient,claimed DESC);
-- A successful claim consumes its digest in the same database operation.
CREATE TRIGGER consume_quick_link AFTER INSERT ON personal_practice_cards
BEGIN
 DELETE FROM quick_links WHERE generation=NEW.generation AND owner=NEW.owner
  AND practice=NEW.practice AND guest=NEW.guest;
END;
