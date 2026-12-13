-- Credentials live in a private file under the module data directory.
CREATE TABLE chat_sources (
    id TEXT PRIMARY KEY,
    viewer TEXT NOT NULL,
    label TEXT NOT NULL COLLATE NOCASE,
    endpoint TEXT NOT NULL,
    authenticated INTEGER NOT NULL,
    UNIQUE(viewer, label),
    UNIQUE(viewer, endpoint)
);
