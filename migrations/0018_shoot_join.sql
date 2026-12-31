-- Temporary sign-up queue. Only the host retains the original shoot code.
CREATE TABLE shoot_join_sessions (
 digest TEXT PRIMARY KEY NOT NULL,
 site_id TEXT NOT NULL,
 generation INTEGER NOT NULL,
 host_id TEXT NOT NULL,
 purpose TEXT NOT NULL CHECK(purpose IN ('practice','roster')),
 expires INTEGER NOT NULL,
 UNIQUE (site_id,generation,host_id)
);
CREATE INDEX shoot_join_expiry ON shoot_join_sessions(expires);

-- Previewing a code leaves no name or account ID on the host's list.
CREATE TABLE shoot_join_requests (
 digest TEXT NOT NULL REFERENCES shoot_join_sessions(digest) ON DELETE CASCADE,
 binding TEXT NOT NULL,
 archer_id TEXT,
 joined INTEGER,
 CHECK ((archer_id IS NULL) = (joined IS NULL)),
 PRIMARY KEY (digest,binding),
 UNIQUE (digest,archer_id)
);
