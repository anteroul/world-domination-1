-- Same schema as server.js (minus PRAGMA journal_mode, which D1 rejects).
CREATE TABLE scores (
  id      INTEGER PRIMARY KEY,
  name    TEXT    NOT NULL,
  score   INTEGER NOT NULL,
  created INTEGER NOT NULL DEFAULT (unixepoch()),
  country TEXT    -- ISO 3166-1 alpha-2, for flags on the board later
);
CREATE INDEX scores_by_score ON scores (score DESC, created ASC);

-- Submission cooldown per client. Workers share no memory between requests,
-- so the in-memory Map from server.js lives here instead. ip is a SHA-256
-- hash of the address, not the address itself.
CREATE TABLE submits (
  ip TEXT    PRIMARY KEY,
  at INTEGER NOT NULL -- milliseconds since the epoch
);
