export const POMMENT_SCHEMA_VERSION = 2;

export const schemaSql = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  first_post_at INTEGER NOT NULL DEFAULT 0,
  latest_post_at INTEGER NOT NULL DEFAULT 0,
  amount INTEGER NOT NULL DEFAULT 0,
  locked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  email_hashed TEXT NOT NULL,
  website TEXT NOT NULL DEFAULT '',
  parent INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0,
  by_admin INTEGER NOT NULL DEFAULT 0,
  receive_email INTEGER NOT NULL DEFAULT 0,
  edit_key TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  orig_content TEXT NOT NULL,
  avatar TEXT NOT NULL DEFAULT '',
  rating REAL NOT NULL DEFAULT 0,
  FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_posts_thread_created ON posts(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_posts_thread_parent ON posts(thread_id, parent);

CREATE TABLE IF NOT EXISTS pomment_import_receipts (
  package_digest TEXT PRIMARY KEY,
  format_version INTEGER NOT NULL,
  plan_digest TEXT NOT NULL,
  thread_count INTEGER NOT NULL,
  comment_count INTEGER NOT NULL,
  completed_at INTEGER NOT NULL
);

-- Restore used to be a resumable multi-request upload; drop its leftover state from older databases.
DROP TRIGGER IF EXISTS block_threads_insert_during_backup_import;
DROP TRIGGER IF EXISTS block_threads_update_during_backup_import;
DROP TRIGGER IF EXISTS block_threads_delete_during_backup_import;
DROP TRIGGER IF EXISTS block_posts_insert_during_backup_import;
DROP TRIGGER IF EXISTS block_posts_update_during_backup_import;
DROP TRIGGER IF EXISTS block_posts_delete_during_backup_import;
DROP TABLE IF EXISTS backup_import_batches;
DROP TABLE IF EXISTS backup_imports;

PRAGMA user_version = ${POMMENT_SCHEMA_VERSION};
`;
