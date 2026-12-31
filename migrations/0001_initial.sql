PRAGMA foreign_keys = ON;
CREATE TABLE site (
 id INTEGER PRIMARY KEY CHECK (id = 1), site_id TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1,
 revision INTEGER NOT NULL DEFAULT 0, initialized INTEGER NOT NULL DEFAULT 0, setup_claim TEXT,
 last_export_at TEXT, last_restore_at TEXT
);
INSERT INTO site(id,site_id) VALUES(1,lower(hex(randomblob(16))));
CREATE TABLE aggregates (
 generation INTEGER NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
 event_id TEXT, entry_id TEXT, keeper_id TEXT, body TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(generation,collection,id)
);
CREATE INDEX aggregate_event ON aggregates(generation,collection,event_id);
CREATE TABLE mutations(id TEXT PRIMARY KEY, generation INTEGER NOT NULL, actor_id TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE journal (
 seq INTEGER PRIMARY KEY AUTOINCREMENT, mutation_id TEXT NOT NULL, generation INTEGER NOT NULL,
 collection TEXT NOT NULL, entity_id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL,
 deleted INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL
);
CREATE INDEX journal_snapshot ON journal(generation,collection,entity_id,seq);
CREATE TABLE audit (
 id TEXT PRIMARY KEY, mutation_id TEXT NOT NULL, generation INTEGER NOT NULL, kind TEXT NOT NULL,
 actor_id TEXT NOT NULL, at TEXT NOT NULL, entry_id TEXT, before_json TEXT, after_json TEXT, reason TEXT
);
CREATE INDEX audit_entry ON audit(generation,entry_id,at);
CREATE TABLE operations (
 generation INTEGER NOT NULL, id TEXT NOT NULL, payload_hash TEXT NOT NULL, body TEXT NOT NULL,
 receipt TEXT NOT NULL, status TEXT NOT NULL, entry_id TEXT NOT NULL, actor_id TEXT NOT NULL,
 received_at TEXT NOT NULL, PRIMARY KEY(generation,id)
);
CREATE TABLE members (user_id TEXT PRIMARY KEY, roles TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE invites (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, email TEXT NOT NULL,
 name TEXT NOT NULL, roles TEXT NOT NULL, expires_at TEXT NOT NULL, claimed_by TEXT, claim_id TEXT, created_by TEXT NOT NULL);
CREATE TABLE metrics (id TEXT PRIMARY KEY, route TEXT NOT NULL, method TEXT NOT NULL, status INTEGER NOT NULL,
 duration_ms REAL NOT NULL, at TEXT NOT NULL);
CREATE INDEX metrics_time ON metrics(at);
CREATE TABLE rate_limits (key TEXT PRIMARY KEY, window INTEGER NOT NULL, count INTEGER NOT NULL);

-- Better Auth 1.7 core schema and username/TOTP plugins. Auth is excluded from portable domain exports.
CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
 emailVerified INTEGER NOT NULL DEFAULT 0, image TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
 username TEXT UNIQUE, displayUsername TEXT, twoFactorEnabled INTEGER DEFAULT 0);
CREATE TABLE "session" (id TEXT PRIMARY KEY, expiresAt INTEGER NOT NULL, token TEXT NOT NULL UNIQUE,
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, ipAddress TEXT, userAgent TEXT,
 userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE);
CREATE INDEX session_user ON "session"(userId);
CREATE TABLE account (id TEXT PRIMARY KEY, accountId TEXT NOT NULL, providerId TEXT NOT NULL,
 userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, accessToken TEXT, refreshToken TEXT, idToken TEXT,
 accessTokenExpiresAt INTEGER, refreshTokenExpiresAt INTEGER, scope TEXT, password TEXT,
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
CREATE INDEX account_user ON account(userId);
CREATE TABLE verification (id TEXT PRIMARY KEY, identifier TEXT NOT NULL, value TEXT NOT NULL,
 expiresAt INTEGER NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
CREATE INDEX verification_identifier ON verification(identifier);
CREATE TABLE twoFactor (id TEXT PRIMARY KEY, secret TEXT NOT NULL, backupCodes TEXT NOT NULL,
 userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, verified INTEGER DEFAULT 1,
 failedVerificationCount INTEGER DEFAULT 0, lockedUntil INTEGER);
CREATE INDEX twofactor_user ON twoFactor(userId);
