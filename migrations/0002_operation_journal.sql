ALTER TABLE operations ADD COLUMN mutation_id TEXT;
CREATE INDEX operations_mutation ON operations(mutation_id);
