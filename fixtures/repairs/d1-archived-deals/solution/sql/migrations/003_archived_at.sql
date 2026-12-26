-- Nullable, so rows written by the deployed Worker stay valid.
ALTER TABLE deals ADD COLUMN archived_at TEXT;
