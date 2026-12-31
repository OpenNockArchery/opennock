-- Capabilities and membership admission proofs are local control records.
-- They are never portable domain data or evidence of profile ownership.
CREATE TABLE hosted_invitations (
 id TEXT PRIMARY KEY,
 token_hash TEXT NOT NULL UNIQUE CHECK(length(token_hash)=64),
 request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
 workspace_id TEXT NOT NULL,
 site_id TEXT NOT NULL,
 generation INTEGER NOT NULL CHECK(generation>0),
 email TEXT NOT NULL,
 name TEXT NOT NULL,
 roles TEXT NOT NULL,
 created_by TEXT NOT NULL,
 created_at TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 revoked_at TEXT,
 accepted_at TEXT,
 accepted_subject TEXT,
 accepted_user_id TEXT,
 mutation_id TEXT NOT NULL UNIQUE REFERENCES mutations(id)
);
CREATE INDEX hosted_invitation_history ON hosted_invitations(generation,created_at,id);
CREATE TABLE hosted_invitation_commands (
 command_id TEXT PRIMARY KEY,
 invitation_id TEXT NOT NULL REFERENCES hosted_invitations(id),
 actor_id TEXT NOT NULL,
 request_hash TEXT NOT NULL,
 receipt TEXT NOT NULL,
 mutation_id TEXT NOT NULL UNIQUE REFERENCES mutations(id)
);
CREATE TABLE hosted_member_admissions (
 invitation_id TEXT PRIMARY KEY REFERENCES hosted_invitations(id),
 issuer TEXT NOT NULL,
 subject TEXT NOT NULL,
 workspace_id TEXT NOT NULL,
 site_id TEXT NOT NULL,
 generation INTEGER NOT NULL CHECK(generation>0),
 user_id TEXT NOT NULL REFERENCES "user"(id),
 mutation_id TEXT NOT NULL UNIQUE REFERENCES mutations(id),
 receipt TEXT NOT NULL,
 accepted_at TEXT NOT NULL
);
CREATE INDEX hosted_member_authority ON hosted_member_admissions(issuer,subject,user_id,workspace_id,site_id,generation);
CREATE TRIGGER hosted_member_admission_immutable BEFORE UPDATE ON hosted_member_admissions
BEGIN SELECT RAISE(ABORT,'Hosted member admission is immutable'); END;
