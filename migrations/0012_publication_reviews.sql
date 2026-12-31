-- Local review state is excluded from portable domain history. A review pins
-- event inputs, not all workspace writes. Triggers cover tombstones, physical
-- deletes and both sides of a moved record in the same authoritative transaction.
CREATE TABLE event_input_versions (
 generation INTEGER NOT NULL,
 event_id TEXT NOT NULL,
 version INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(generation,event_id)
);
CREATE TRIGGER publication_input_insert AFTER INSERT ON aggregates
WHEN NEW.collection IN ('events','rounds','entries','scores','grants','laneVisits','classificationAssignments')
BEGIN
 INSERT INTO event_input_versions(generation,event_id,version)
 VALUES(NEW.generation,CASE WHEN NEW.collection='events' THEN NEW.id ELSE json_extract(NEW.body,'$.eventId') END,1)
 ON CONFLICT(generation,event_id) DO UPDATE SET version=version+1;
END;
-- An ordinary edit bumps its scope once; moved records invalidate both scopes.
CREATE TRIGGER publication_input_update AFTER UPDATE ON aggregates
WHEN OLD.collection IN ('events','rounds','entries','scores','grants','laneVisits','classificationAssignments')
 OR NEW.collection IN ('events','rounds','entries','scores','grants','laneVisits','classificationAssignments')
BEGIN
 INSERT INTO event_input_versions(generation,event_id,version)
 SELECT OLD.generation,CASE WHEN OLD.collection='events' THEN OLD.id ELSE json_extract(OLD.body,'$.eventId') END,1
 WHERE OLD.collection IN ('events','rounds','entries','scores','grants','laneVisits','classificationAssignments')
 ON CONFLICT(generation,event_id) DO UPDATE SET version=version+1;
 INSERT INTO event_input_versions(generation,event_id,version)
 SELECT NEW.generation,CASE WHEN NEW.collection='events' THEN NEW.id ELSE json_extract(NEW.body,'$.eventId') END,1
 WHERE NEW.collection IN ('events','rounds','entries','scores','grants','laneVisits','classificationAssignments')
 AND (OLD.collection NOT IN ('events','rounds','entries','scores','grants','laneVisits','classificationAssignments')
  OR OLD.generation!=NEW.generation
  OR (CASE WHEN OLD.collection='events' THEN OLD.id ELSE json_extract(OLD.body,'$.eventId') END)
   IS NOT (CASE WHEN NEW.collection='events' THEN NEW.id ELSE json_extract(NEW.body,'$.eventId') END))
 ON CONFLICT(generation,event_id) DO UPDATE SET version=version+1;
END;
CREATE TRIGGER publication_input_delete AFTER DELETE ON aggregates
WHEN OLD.collection IN ('events','rounds','entries','scores','grants','laneVisits','classificationAssignments')
BEGIN
 INSERT INTO event_input_versions(generation,event_id,version)
 VALUES(OLD.generation,CASE WHEN OLD.collection='events' THEN OLD.id ELSE json_extract(OLD.body,'$.eventId') END,1)
 ON CONFLICT(generation,event_id) DO UPDATE SET version=version+1;
END;
CREATE TABLE publication_reviews (
 id TEXT PRIMARY KEY,
 site_id TEXT NOT NULL,
 generation INTEGER NOT NULL,
 actor_id TEXT NOT NULL,
 event_id TEXT NOT NULL,
 round_id TEXT NOT NULL,
 source_revision INTEGER NOT NULL,
 input_version INTEGER NOT NULL,
 request_hash TEXT NOT NULL,
 body TEXT NOT NULL CHECK(length(CAST(body AS BLOB))<=262144),
 status TEXT NOT NULL CHECK(status IN ('building','ready','published')),
 after_id TEXT NOT NULL DEFAULT '',
 part_count INTEGER NOT NULL DEFAULT 0 CHECK(part_count BETWEEN 0 AND 1000),
 part_bytes INTEGER NOT NULL DEFAULT 0 CHECK(part_bytes BETWEEN 0 AND 33554432),
 preview TEXT,
 proof_version INTEGER,
 check_version INTEGER,
 check_after TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL,
 expires_at TEXT
);
CREATE INDEX publication_review_owner ON publication_reviews(site_id,generation,actor_id,event_id,round_id,status);
CREATE INDEX publication_review_expiry ON publication_reviews(expires_at) WHERE status!='published';
CREATE TABLE publication_review_parts (
 review_id TEXT NOT NULL REFERENCES publication_reviews(id) ON DELETE CASCADE,
 entry_id TEXT NOT NULL,
 id TEXT NOT NULL,
 hash TEXT NOT NULL,
 body TEXT NOT NULL CHECK(length(CAST(body AS BLOB))<=524288),
 summary TEXT NOT NULL,
 PRIMARY KEY(review_id,entry_id),
 UNIQUE(review_id,id)
);
CREATE INDEX aggregate_publication_parts ON aggregates(generation,json_extract(body,'$.publicationId'),id)
 WHERE collection='publicationParts' AND deleted=0;

-- Only the review writer inserts parts. Existing frozen evidence cannot change.
CREATE TRIGGER publication_review_parts_immutable BEFORE UPDATE ON publication_review_parts
BEGIN SELECT RAISE(ABORT,'Publication review evidence is immutable'); END;
-- Bound rows scanned as well as bytes returned. The final id column supports
-- keyset order within the exact event/round/entry or account scope.
CREATE INDEX aggregate_publication_entry_inputs ON aggregates(
 generation,collection,event_id,COALESCE(json_extract(body,'$.roundId'),event_id),entry_id,id
) WHERE deleted=0;
CREATE INDEX aggregate_publication_actor_grants ON aggregates(
 generation,collection,event_id,json_extract(body,'$.userId'),COALESCE(json_extract(body,'$.roundId'),event_id),id
) WHERE deleted=0 AND collection='grants';
CREATE INDEX aggregate_event_id_page ON aggregates(generation,collection,event_id,id) WHERE deleted=0;
