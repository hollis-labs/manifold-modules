CREATE TABLE topics (
  id          TEXT PRIMARY KEY,
  seat        TEXT NOT NULL,
  title       TEXT NOT NULL,
  summary     TEXT NOT NULL DEFAULT '',
  position    INTEGER NOT NULL DEFAULT 0,
  focus       TEXT NOT NULL DEFAULT '',
  session     TEXT NOT NULL DEFAULT '',
  claimed_at  TEXT NOT NULL DEFAULT '',
  settled_at  TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX topics_seat ON topics (seat, settled_at, position);
CREATE INDEX topics_session ON topics (session);

CREATE TABLE topic_items (
  id         TEXT PRIMARY KEY,
  topic_id   TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  position   INTEGER NOT NULL DEFAULT 0,
  done_at    TEXT NOT NULL DEFAULT '',
  done_by    TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX topic_items_topic ON topic_items (topic_id, position);

-- What the agent keeps about a topic. Every save is a new revision; none is overwritten.
CREATE TABLE topic_context (
  topic_id   TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  revision   INTEGER NOT NULL,
  narrative  TEXT NOT NULL DEFAULT '',
  left_off   TEXT NOT NULL DEFAULT '',
  practices  TEXT NOT NULL DEFAULT '',
  related    TEXT NOT NULL DEFAULT '[]',
  session    TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (topic_id, revision)
);
