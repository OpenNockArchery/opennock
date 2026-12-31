-- Officials review scores the server kept but did not accept. Decisions are
-- ordinary portable records. This only makes finding the kept work cheap.
CREATE INDEX operations_rejected_event ON operations(generation,json_extract(body,'$.eventId'))
 WHERE status='rejected';
