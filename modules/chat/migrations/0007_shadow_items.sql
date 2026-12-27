-- Preserve the source row, including prior corrections. Existing previews keep
-- their original ID and scope. Never re-interpret a reviewed message on replay.
CREATE TABLE chat_shadow_items (
    id INTEGER PRIMARY KEY,
    sample INTEGER NOT NULL REFERENCES chat_shadow_samples(id),
    position INTEGER NOT NULL CHECK(position > 0),
    total INTEGER NOT NULL CHECK(total >= position),
    excerpt TEXT NOT NULL,
    proposal TEXT NOT NULL,
    correction TEXT NOT NULL DEFAULT '',
    UNIQUE(sample, position)
);
INSERT INTO chat_shadow_items(id,sample,position,total,excerpt,proposal,correction)
    SELECT id,id,1,1,excerpt,proposal,correction FROM chat_shadow_samples;
