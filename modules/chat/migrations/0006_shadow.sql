-- A trial observes one origin at a time. Empty origin means direct delivery.
CREATE TABLE chat_shadow (
    viewer TEXT PRIMARY KEY,
    origin TEXT NOT NULL,
    since TEXT NOT NULL,
    revision INTEGER NOT NULL
);
CREATE TABLE chat_shadow_samples (
    id INTEGER PRIMARY KEY,
    viewer TEXT NOT NULL,
    origin TEXT NOT NULL,
    thread TEXT NOT NULL,
    message TEXT NOT NULL,
    observed TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    proposal TEXT NOT NULL,
    correction TEXT NOT NULL DEFAULT '',
    UNIQUE(viewer, origin, thread, message)
);
CREATE INDEX chat_shadow_review ON chat_shadow_samples(viewer, origin, id);
