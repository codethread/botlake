-- Empty legacy Activity tables omitted; Activity cutover has its own stopped migration fixture.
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

CREATE INDEX attrs_hot ON attributes(key, value) WHERE archived = 0;

CREATE INDEX edges_to ON edges(to_id, relation);

CREATE UNIQUE INDEX single_serves ON edges(from_id) WHERE relation = 'serves';

CREATE INDEX burns_node_id ON burns(node_id);

CREATE INDEX references_workspace ON node_references(workspace, node_id);

CREATE INDEX references_lake ON node_references(lakeId, node_id);
