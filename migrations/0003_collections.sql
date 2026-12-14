CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
ALTER TABLE files ADD COLUMN collection_id TEXT;
ALTER TABLE files ADD COLUMN path TEXT;
CREATE INDEX IF NOT EXISTS idx_files_collection_id ON files(collection_id);
