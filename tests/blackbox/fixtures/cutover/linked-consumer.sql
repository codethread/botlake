-- Logical copy of the offline linked consumer backup.

-- Only a redacted closed task, acknowledged mail, and their relation are retained.

PRAGMA user_version = 1;
PRAGMA foreign_keys = ON;
BEGIN;

CREATE TABLE lease_claims (
  lease TEXT NOT NULL,
  slot INTEGER NOT NULL,
  token TEXT NOT NULL UNIQUE,
  holder TEXT NOT NULL,
  reason TEXT NOT NULL,
  cwd TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  PRIMARY KEY (lease, slot)
);

CREATE TABLE lease_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  lease TEXT NOT NULL,
  slot INTEGER NOT NULL,
  holder TEXT NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  token TEXT NOT NULL
);

INSERT INTO lake_metadata (singleton, lake_id) VALUES
  (1, '00000000-0000-4000-8000-000000000200');

INSERT INTO nodes (id, title, state, created_at, updated_at, revision) VALUES
  ('201-sample-cabin', 'linked consumer copied task', 'closed', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 1),
  ('202-sample-cabin', 'linked consumer copied mail', 'active', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 1);

INSERT INTO edges (from_id, to_id, relation, attributes) VALUES
  ('202-sample-cabin', '201-sample-cabin', 'mail/about', '{}');

INSERT INTO attributes (node_id, key, value) VALUES
  ('201-sample-cabin', 'work/abandonments', '[]'),
  ('201-sample-cabin', 'work/assignments', '[]'),
  ('201-sample-cabin', 'work/audience', '"AFK"'),
  ('201-sample-cabin', 'work/closures', '[{"at":"2020-01-01T00:00:00.000Z","by":"fixture"}]'),
  ('201-sample-cabin', 'work/criteria', '[]'),
  ('201-sample-cabin', 'work/description', '"Redacted fixture"'),
  ('201-sample-cabin', 'work/item', 'true'),
  ('201-sample-cabin', 'work/kind', '"task"'),
  ('201-sample-cabin', 'work/origin', '"planned"'),
  ('201-sample-cabin', 'work/priority', '"P2"'),
  ('201-sample-cabin', 'work/reopenings', '[]'),
  ('202-sample-cabin', 'mail/body', '"Redacted fixture"'),
  ('202-sample-cabin', 'mail/delivery', '{"status":"acknowledged","deliveredAt":1577836800000,"acknowledgedAt":1577836800000}'),
  ('202-sample-cabin', 'mail/from', '"fixture-sender"'),
  ('202-sample-cabin', 'mail/message', 'true'),
  ('202-sample-cabin', 'mail/to', '"fixture"'),
  ('202-sample-cabin', 'mail/urgent', 'false');

COMMIT;
