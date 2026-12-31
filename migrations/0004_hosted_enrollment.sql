-- Workspace-local authentication/control records. These are not portable
-- domain aggregates and never establish relationships to archer profiles.
CREATE TABLE workspace_owners (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  user_id TEXT NOT NULL UNIQUE REFERENCES "user"(id),
  established_at TEXT NOT NULL
);
CREATE TABLE hosted_identities (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL UNIQUE REFERENCES "user"(id),
  linked_at TEXT NOT NULL,
  PRIMARY KEY(issuer,subject)
);
-- Keep the original receipt even if membership is subsequently removed. A
-- receipt is historical evidence, not a session or a permission grant.
CREATE TABLE hosted_enrollments (
  reservation_id TEXT PRIMARY KEY,
  reservation_hash TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation > 0),
  user_id TEXT NOT NULL,
  mutation_id TEXT NOT NULL UNIQUE REFERENCES mutations(id),
  receipt TEXT NOT NULL,
  created_at TEXT NOT NULL
);
