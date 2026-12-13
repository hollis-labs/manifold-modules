-- Keep current IDs, grants and token bindings when enabling Exo task sources.
CREATE TABLE chat_routes (
    id TEXT PRIMARY KEY,
    viewer TEXT NOT NULL,
    label TEXT NOT NULL COLLATE NOCASE,
    endpoint TEXT NOT NULL,
    authenticated INTEGER NOT NULL,
    kind TEXT NOT NULL DEFAULT '' CHECK (kind IN ('', 'app', 'service', 'exo', 'exo-queue')),
    grant_target TEXT NOT NULL DEFAULT '',
    UNIQUE(viewer, label),
    UNIQUE(viewer, endpoint, grant_target)
);
INSERT INTO chat_routes (id, viewer, label, endpoint, authenticated, kind, grant_target)
    SELECT id, viewer, label, endpoint, authenticated, kind, grant_target FROM chat_sources;
DROP TABLE chat_sources;
ALTER TABLE chat_routes RENAME TO chat_sources;
