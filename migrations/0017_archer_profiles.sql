-- Independent accounts can choose discoverability without creating a club record.
CREATE TABLE archer_profiles (
 generation INTEGER NOT NULL,
 user_id TEXT NOT NULL,
 code TEXT NOT NULL UNIQUE,
 person_id TEXT NOT NULL UNIQUE,
 visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('private','club','public')),
 PRIMARY KEY(generation,user_id)
);
CREATE TABLE archer_tickets (
 generation INTEGER NOT NULL,
 user_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('ARCHER','CLUB')),
 digest TEXT NOT NULL UNIQUE,
 expires INTEGER NOT NULL,
 bow TEXT,
 PRIMARY KEY(generation,user_id,kind),
 FOREIGN KEY(generation,user_id) REFERENCES archer_profiles(generation,user_id) ON DELETE CASCADE
);
CREATE INDEX archer_ticket_expiry ON archer_tickets(expires);
