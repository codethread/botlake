-- Shared schema copied from the offline lake backups.

CREATE TABLE nodes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'closed', 'replaced')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL
);

CREATE TABLE attributes (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL CHECK (json_valid(value)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  PRIMARY KEY (node_id, key)
);

CREATE TABLE edges (
  from_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  to_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  relation TEXT NOT NULL,
  attributes TEXT NOT NULL CHECK (json_valid(attributes)),
  PRIMARY KEY (from_id, to_id, relation),
  CHECK (from_id <> to_id)
);

CREATE TABLE acyclic_relations (relation TEXT PRIMARY KEY);

CREATE TABLE immutable_keys (key TEXT PRIMARY KEY);

CREATE TABLE burns (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE TABLE wakes (
  key TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  handler TEXT NOT NULL,
  payload TEXT NOT NULL,
  generation TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE wake_history (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  generation TEXT NOT NULL,
  status TEXT NOT NULL,
  at INTEGER NOT NULL,
  error TEXT
);

CREATE TABLE flag_overrides (
  name TEXT PRIMARY KEY,
  flag TEXT
);

CREATE TABLE run_activity (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, invocation TEXT, identity TEXT,
  provider TEXT NOT NULL, session_id TEXT, session_path TEXT,
  capabilities TEXT NOT NULL DEFAULT '[]', started_at INTEGER NOT NULL,
  last_observed_at INTEGER, ended_at INTEGER, expires_at INTEGER,
  expired_at INTEGER, event_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE run_activity_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  activity_id TEXT NOT NULL REFERENCES run_activity(id), at INTEGER NOT NULL,
  kind TEXT NOT NULL, turn_id TEXT, call_id TEXT, tool TEXT, role TEXT,
  summary TEXT NOT NULL, outcome TEXT, truncated INTEGER NOT NULL, usage TEXT
);

CREATE VIRTUAL TABLE run_activity_search USING fts5(
  summary, content='run_activity_events', content_rowid='sequence'
);

CREATE TABLE lake_metadata (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  lake_id TEXT NOT NULL UNIQUE
);

CREATE TABLE node_references (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  lakeId TEXT NOT NULL,
  workspace TEXT NOT NULL,
  nodeId TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  observedAt INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('current', 'stale', 'missing')),
  kind TEXT,
  UNIQUE (lakeId, nodeId)
);

CREATE TABLE run_activity_totals (
  activity_id TEXT PRIMARY KEY REFERENCES run_activity(id), usage TEXT NOT NULL
);

CREATE INDEX attrs_hot ON attributes(key, value) WHERE archived = 0;

CREATE INDEX edges_to ON edges(to_id, relation);

CREATE UNIQUE INDEX single_serves ON edges(from_id) WHERE relation = 'serves';

CREATE INDEX burns_node_id ON burns(node_id);

CREATE INDEX run_activity_runs ON run_activity(run_id);

CREATE INDEX run_activity_identities ON run_activity(identity);

CREATE INDEX run_activity_expiry ON run_activity(expires_at)
  WHERE expired_at IS NULL;

CREATE INDEX run_activity_page ON run_activity_events(activity_id, sequence);

CREATE INDEX run_activity_calls ON run_activity_events(activity_id, call_id, kind);

CREATE INDEX references_workspace ON node_references(workspace, node_id);

CREATE INDEX references_lake ON node_references(lakeId, node_id);

CREATE INDEX run_activity_sessions ON run_activity(session_id);

CREATE TRIGGER run_activity_search_insert AFTER INSERT ON run_activity_events BEGIN
  INSERT INTO run_activity_search(rowid, summary) VALUES (new.sequence, new.summary);
  END;

CREATE TRIGGER run_activity_search_delete AFTER DELETE ON run_activity_events BEGIN
  INSERT INTO run_activity_search(run_activity_search, rowid, summary)
      VALUES ('delete', old.sequence, old.summary);
  END;
