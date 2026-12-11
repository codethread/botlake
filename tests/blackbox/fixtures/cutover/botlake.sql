-- Logical copy of the offline botlake backup.

-- Only a redacted closed task, acknowledged mail, and their relation are retained.

PRAGMA user_version = 1;
PRAGMA foreign_keys = ON;
BEGIN;

CREATE TABLE cron_jobs (
  id TEXT PRIMARY KEY,
  spec TEXT NOT NULL,
  next_at INTEGER NOT NULL,
  enabled INTEGER NOT NULL
);

CREATE TABLE cron_occurrences (
  id TEXT PRIMARY KEY,
  job TEXT NOT NULL REFERENCES cron_jobs(id),
  scheduled_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER,
  result TEXT,
  error TEXT
);

CREATE INDEX cron_due ON cron_occurrences(status, retry_at);

INSERT INTO lake_metadata (singleton, lake_id) VALUES
  (1, '00000000-0000-4000-8000-000000000100');

INSERT INTO nodes (id, title, state, created_at, updated_at, revision) VALUES
  ('101-sample-cabin', 'botlake copied task', 'closed', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 1),
  ('102-sample-cabin', 'botlake copied mail', 'active', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 1);

INSERT INTO edges (from_id, to_id, relation, attributes) VALUES
  ('102-sample-cabin', '101-sample-cabin', 'mail/about', '{}');

INSERT INTO attributes (node_id, key, value) VALUES
  ('101-sample-cabin', 'work/abandonments', '[]'),
  ('101-sample-cabin', 'work/assignments', '[]'),
  ('101-sample-cabin', 'work/audience', '"AFK"'),
  ('101-sample-cabin', 'work/closures', '[{"at":"2020-01-01T00:00:00.000Z","by":"fixture"}]'),
  ('101-sample-cabin', 'work/criteria', '[]'),
  ('101-sample-cabin', 'work/description', '"Redacted fixture"'),
  ('101-sample-cabin', 'work/item', 'true'),
  ('101-sample-cabin', 'work/kind', '"task"'),
  ('101-sample-cabin', 'work/origin', '"planned"'),
  ('101-sample-cabin', 'work/priority', '"P2"'),
  ('101-sample-cabin', 'work/reopenings', '[]'),
  ('102-sample-cabin', 'mail/body', '"Redacted fixture"'),
  ('102-sample-cabin', 'mail/delivery', '{"status":"acknowledged","deliveredAt":1577836800000,"acknowledgedAt":1577836800000}'),
  ('102-sample-cabin', 'mail/from', '"fixture-sender"'),
  ('102-sample-cabin', 'mail/message', 'true'),
  ('102-sample-cabin', 'mail/to', '"fixture"'),
  ('102-sample-cabin', 'mail/urgent', 'false');

COMMIT;
