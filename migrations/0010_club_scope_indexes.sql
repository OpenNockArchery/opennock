-- Clubs stay within the existing workspace/site database and generation.
-- These indexes add no inferred club, affiliation, or account authority.
CREATE INDEX aggregate_club_catalog ON aggregates(generation,collection,deleted,id)
 WHERE collection='clubs';
CREATE UNIQUE INDEX aggregate_club_person ON aggregates(generation,json_extract(body,'$.clubId'),json_extract(body,'$.personId'))
 WHERE collection='clubMemberships' AND deleted=0;
CREATE INDEX aggregate_person_clubs ON aggregates(generation,json_extract(body,'$.personId'),json_extract(body,'$.clubId'),id)
 WHERE collection='clubMemberships' AND deleted=0;
CREATE INDEX aggregate_club_membership_page ON aggregates(generation,json_extract(body,'$.clubId'),id)
 WHERE collection='clubMemberships' AND deleted=0;
CREATE UNIQUE INDEX aggregate_club_authority_user ON aggregates(generation,json_extract(body,'$.clubId'),json_extract(body,'$.userId'))
 WHERE collection='clubAuthorities' AND deleted=0;
CREATE INDEX aggregate_user_club_authority ON aggregates(generation,json_extract(body,'$.userId'),json_extract(body,'$.clubId'),id)
 WHERE collection='clubAuthorities' AND deleted=0;
CREATE INDEX aggregate_club_authority_page ON aggregates(generation,json_extract(body,'$.clubId'),id)
 WHERE collection='clubAuthorities' AND deleted=0;

-- An imported authority remains historical until a current explicit command
-- creates this local activation. Never include these rows in portable exports.
CREATE TABLE club_authority_activations (
 generation INTEGER NOT NULL CHECK(typeof(generation)='integer' AND generation BETWEEN 1 AND 9007199254740991),
 authority_id TEXT NOT NULL,
 authority_version INTEGER NOT NULL CHECK(typeof(authority_version)='integer' AND authority_version BETWEEN 1 AND 200),
 PRIMARY KEY(generation,authority_id)
);
