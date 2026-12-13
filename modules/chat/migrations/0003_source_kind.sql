-- Empty is the original, automatically included standalone connection.
ALTER TABLE chat_sources ADD COLUMN kind TEXT NOT NULL DEFAULT ''
    CHECK (kind IN ('', 'app', 'service'));
