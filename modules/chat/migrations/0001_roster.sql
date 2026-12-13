-- Private to the viewer in this app's module store. No agent records or authority.
CREATE TABLE roster_preferences (
    viewer TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    preferences TEXT NOT NULL
);
