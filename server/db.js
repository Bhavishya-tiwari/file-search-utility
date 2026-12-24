import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Bump when the tables change; the index is then rebuilt from scratch on the next scan.
const SCHEMA_VERSION = 2;

const SCHEMA = `
  CREATE TABLE files (
    id     INTEGER PRIMARY KEY,
    dir    TEXT    NOT NULL,          -- absolute path of the containing folder
    name   TEXT    NOT NULL,
    ext    TEXT    NOT NULL,          -- lowercase, no dot
    kind   TEXT    NOT NULL,          -- image | video | audio | sheet | pdf | doc | folder | ...
    is_dir INTEGER NOT NULL,          -- 1 for folders that the scanner descends into
    size   INTEGER NOT NULL,
    mtime  INTEGER NOT NULL,          -- milliseconds since the epoch
    repo   INTEGER NOT NULL,          -- 1 when it lives inside a git repository
    UNIQUE (dir, name)
  );
  CREATE INDEX files_kind_repo_mtime ON files (kind, repo, mtime DESC);
  CREATE INDEX files_mtime ON files (mtime DESC);

  -- Trigram index over file names: substring search that ignores case and accents.
  -- Contentless: it stores only the index, the names live in "files".
  CREATE VIRTUAL TABLE files_fts USING fts5 (
    hay, tokenize = 'trigram remove_diacritics 1', content = '', contentless_delete = 1
  );
  CREATE TRIGGER files_after_delete AFTER DELETE ON files BEGIN
    DELETE FROM files_fts WHERE rowid = old.id;
  END;

  -- Every word that appears in a file name, for spelling correction.
  CREATE TABLE words (word TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;

  CREATE TABLE downloads (
    id      INTEGER PRIMARY KEY,
    path    TEXT    NOT NULL UNIQUE,
    dir     TEXT    NOT NULL,
    name    TEXT    NOT NULL,
    ext     TEXT    NOT NULL,
    kind    TEXT    NOT NULL,
    app     TEXT    NOT NULL,         -- Chrome, Edge, Slack, AirDrop, ...
    profile TEXT    NOT NULL,         -- browser profile or Slack workspace, may be ''
    host    TEXT    NOT NULL,         -- site it came from, host name only
    at      INTEGER NOT NULL,         -- milliseconds since the epoch
    size    INTEGER NOT NULL,
    present INTEGER NOT NULL          -- 0 when the file has since been moved or deleted
  );

  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
`;

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'index.db'));
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  if (version !== SCHEMA_VERSION) {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Another connection may have created the schema while we waited for the lock.
      if (db.prepare('PRAGMA user_version').get().user_version !== SCHEMA_VERSION) {
        db.exec(`
          DROP TABLE IF EXISTS files_fts;
          DROP TABLE IF EXISTS files;
          DROP TABLE IF EXISTS words;
          DROP TABLE IF EXISTS downloads;
          DROP TABLE IF EXISTS meta;
        `);
        db.exec(SCHEMA);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return db;
}

export function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : null;
}

export function setMeta(db, key, value) {
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
}
