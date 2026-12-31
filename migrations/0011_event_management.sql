-- Explicit event organization and registration; no hosting club grants access.
CREATE UNIQUE INDEX aggregate_event_host ON aggregates(generation,json_extract(body,'$.eventId'))
 WHERE collection='eventHosts' AND deleted=0;
CREATE INDEX aggregate_host_club_events ON aggregates(generation,json_extract(body,'$.host.clubId'),id)
 WHERE collection='eventHosts' AND deleted=0;
CREATE INDEX aggregate_open_event_registration ON aggregates(generation,json_extract(body,'$.registrationOpen'),id)
 WHERE collection='eventHosts' AND deleted=0;
CREATE UNIQUE INDEX aggregate_event_authority_user ON aggregates(generation,json_extract(body,'$.eventId'),json_extract(body,'$.userId'))
 WHERE collection='eventAuthorities' AND deleted=0;
CREATE INDEX aggregate_user_event_authority ON aggregates(generation,json_extract(body,'$.userId'),json_extract(body,'$.eventId'),id)
 WHERE collection='eventAuthorities' AND deleted=0;
CREATE INDEX aggregate_event_authority_page ON aggregates(generation,event_id,id)
 WHERE collection='eventAuthorities' AND deleted=0;
CREATE UNIQUE INDEX aggregate_registration_entry ON aggregates(generation,json_extract(body,'$.entryId'))
 WHERE collection='eventRegistrations' AND deleted=0;
CREATE UNIQUE INDEX aggregate_registration_person_bow ON aggregates(generation,json_extract(body,'$.eventId'),json_extract(body,'$.personId'),json_extract(body,'$.bow'))
 WHERE collection='eventRegistrations' AND deleted=0;
CREATE INDEX aggregate_event_registration_page ON aggregates(generation,event_id,id)
 WHERE collection='eventRegistrations' AND deleted=0;
CREATE INDEX aggregate_person_event_registration ON aggregates(generation,json_extract(body,'$.personId'),json_extract(body,'$.eventId'),id)
 WHERE collection='eventRegistrations' AND deleted=0;

-- This local control table is never exported or restored with domain history.
CREATE TABLE event_authority_activations (
 generation INTEGER NOT NULL CHECK(typeof(generation)='integer' AND generation BETWEEN 1 AND 9007199254740991),
 authority_id TEXT NOT NULL,
 authority_version INTEGER NOT NULL CHECK(typeof(authority_version)='integer' AND authority_version BETWEEN 1 AND 200),
 PRIMARY KEY(generation,authority_id)
);
