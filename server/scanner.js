// Walks the configured folders and brings the index in line with what is on disk.
// For each folder it compares the directory listing with the rows already stored for
// that folder and writes only the differences, so a rescan of an unchanged disk writes
// almost nothing.

import fs from 'node:fs';
import { openDb, setMeta } from './db.js';
import { refreshDownloads } from './downloads.js';
import { kindOf, PACKAGE_EXTS } from './kinds.js';
import { extOf, haystack, joinPath, nameWords, subtreeRange } from './text.js';

export function runScan(config, onProgress = () => {}) {
  const startedAt = Date.now();
  const db = openDb(config.dataDir);
  const stats = { phase: 'downloads', dirs: 0, items: 0, added: 0, removed: 0, updated: 0, unreadable: 0 };
  let downloads = { count: 0, errors: [] };

  try {
    if (config.collectDownloads) {
      try {
        downloads = refreshDownloads(db, config);
      } catch (err) {
        downloads = { count: 0, errors: [err.message] };
      }
    }
    stats.phase = 'files';
    onProgress({ ...stats, downloadsReady: true });

    walk(db, config, stats, onProgress);

    const wordCount = db.prepare('SELECT count(*) AS n FROM words').get().n;
    if (stats.added || stats.removed || wordCount === 0) {
      stats.phase = 'words';
      onProgress({ ...stats });
      rebuildWords(db);
    }

    const summary = {
      finishedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      total: db.prepare('SELECT count(*) AS n FROM files').get().n,
      dirs: stats.dirs,
      added: stats.added,
      removed: stats.removed,
      updated: stats.updated,
      unreadable: stats.unreadable,
      downloads: downloads.count,
      downloadErrors: downloads.errors,
    };
    setMeta(db, 'last_scan', summary);
    return summary;
  } finally {
    db.close();
  }
}

function walk(db, config, stats, onProgress) {
  const excludeNames = new Set(config.excludeNames);
  const excludePaths = new Set(config.excludePaths);
  const roots = config.roots.filter((r) => !excludePaths.has(r));

  const selectChildren = db.prepare('SELECT id, name, is_dir, size, mtime, repo FROM files WHERE dir = ?');
  const insertFile = db.prepare(
    'INSERT INTO files (dir, name, ext, kind, is_dir, size, mtime, repo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insertFts = db.prepare('INSERT INTO files_fts (rowid, hay) VALUES (?, ?)');
  const updateFile = db.prepare('UPDATE files SET size = ?, mtime = ?, repo = ? WHERE id = ?');
  const deleteFile = db.prepare('DELETE FROM files WHERE id = ?');
  const deleteTree = db.prepare('DELETE FROM files WHERE dir = ? OR (dir >= ? AND dir < ?)');

  let pending = 0;
  let lastCommit = Date.now();
  let lastReport = 0;
  const checkpoint = (force = false) => {
    const now = Date.now();
    // Commit in batches so the dashboard sees results arrive while the first scan runs.
    if (force || pending >= 5000 || (pending > 0 && now - lastCommit > 1500)) {
      db.exec('COMMIT');
      db.exec('BEGIN');
      pending = 0;
      lastCommit = now;
    }
    if (force || now - lastReport > 300) {
      lastReport = now;
      onProgress({ ...stats });
    }
  };

  const remove = (row, fullPath) => {
    if (row.is_dir) stats.removed += Number(deleteTree.run(fullPath, ...subtreeRange(fullPath)).changes);
    deleteFile.run(row.id);
    stats.removed++;
    pending++;
  };

  db.exec('BEGIN');
  try {
    // Forget anything that lives outside the configured roots (the roots were edited).
    if (roots.length) {
      const inRoots = roots.map(() => '(dir = ? OR (dir >= ? AND dir < ?))').join(' OR ');
      const res = db.prepare(`DELETE FROM files WHERE NOT (${inRoots})`).run(...roots.flatMap((r) => [r, ...subtreeRange(r)]));
      stats.removed += Number(res.changes);
    }

    // Each stack entry is [folder, whether it is inside a git repository].
    const stack = roots.map((r) => [r, false]).reverse();
    while (stack.length) {
      const [dir, parentInRepo] = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (err) {
        // Keep what we knew about a folder we cannot read right now (permissions, or an
        // unplugged drive). A folder that is really gone is removed via its parent's listing.
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') stats.unreadable++;
        continue;
      }
      stats.dirs++;
      // Files inside a git checkout are mostly source and fixtures; they are still indexed,
      // but flagged so that personal files can be listed and ranked ahead of them.
      const inRepo = parentInRepo || entries.some((e) => e.name === '.git');
      const repo = inRepo ? 1 : 0;

      const known = new Map();
      for (const row of selectChildren.all(dir)) known.set(row.name, row);

      for (const entry of entries) {
        const name = entry.name;
        if (!config.includeHidden && name.charCodeAt(0) === 46 /* . */) continue;
        if (excludeNames.has(name)) continue;
        const isDirectory = entry.isDirectory();
        if (!isDirectory && !entry.isFile()) continue; // symlinks, sockets, ...
        const full = joinPath(dir, name);
        if (excludePaths.has(full)) continue;

        let stat;
        try {
          stat = fs.lstatSync(full);
        } catch {
          continue; // vanished between listing and stat
        }
        const ext = extOf(name);
        const descend = isDirectory && !PACKAGE_EXTS.has(ext);
        const isDir = descend ? 1 : 0;
        const size = isDirectory ? 0 : stat.size;
        const mtime = Math.floor(stat.mtimeMs);

        const row = known.get(name);
        if (row) known.delete(name);
        if (row && row.is_dir === isDir) {
          if (row.size !== size || row.mtime !== mtime || row.repo !== repo) {
            updateFile.run(size, mtime, repo, row.id);
            stats.updated++;
            pending++;
          }
        } else {
          if (row) remove(row, full); // a file became a folder or the other way round
          const { lastInsertRowid } = insertFile.run(dir, name, ext, kindOf(ext, descend), isDir, size, mtime, repo);
          insertFts.run(lastInsertRowid, haystack(name));
          stats.added++;
          pending++;
        }
        stats.items++;
        if (descend) stack.push([full, inRepo]);
      }

      // Whatever is still in `known` is no longer on disk (or is now excluded).
      for (const row of known.values()) remove(row, joinPath(dir, row.name));
      checkpoint();
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  onProgress({ ...stats });
}

function rebuildWords(db) {
  const counts = new Map();
  for (const { name } of db.prepare('SELECT name FROM files').iterate()) {
    for (const word of new Set(nameWords(name))) counts.set(word, (counts.get(word) || 0) + 1);
  }
  const insert = db.prepare('INSERT INTO words (word, n) VALUES (?, ?)');
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM words');
    for (const [word, n] of counts) insert.run(word, n);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
