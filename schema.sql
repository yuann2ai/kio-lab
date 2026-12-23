CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  upload_id TEXT,
  ready INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  downloads INTEGER NOT NULL DEFAULT 0,
  ttl INTEGER,
  max_downloads INTEGER,
  collection_id TEXT,
  path TEXT
);
CREATE INDEX IF NOT EXISTS idx_files_collection_id ON files(collection_id);
CREATE TABLE IF NOT EXISTS parts (
  file_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  etag TEXT NOT NULL,
  PRIMARY KEY (file_id, n)
);
CREATE TABLE IF NOT EXISTS login_attempts (
  ip TEXT NOT NULL,
  at INTEGER NOT NULL
);
