// Collects "what did I download recently" from three places:
//   1. Chromium browsers (Chrome, Edge, Brave, Arc, ...): the downloads table of every profile.
//   2. Slack: the download list in its root-state.json.
//   3. Everything else (Safari, Firefox, AirDrop, WhatsApp, ...): the quarantine tag that macOS
//      puts on downloaded files, which records the app and the time.
// Only the file path, app, profile name, source host and time are kept. Full URLs are not
// stored, since download links often carry access tokens.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { kindOf, PACKAGE_EXTS } from './kinds.js';
import { editDistance, extOf, fold, nameWords, squash, tokenize, typoBudget } from './text.js';

const APP_SUPPORT = path.join(os.homedir(), 'Library', 'Application Support');

const CHROMIUM_BROWSERS = [
  ['Chrome', 'Google/Chrome'],
  ['Chrome Beta', 'Google/Chrome Beta'],
  ['Chrome Canary', 'Google/Chrome Canary'],
  ['Edge', 'Microsoft Edge'],
  ['Brave', 'BraveSoftware/Brave-Browser'],
  ['Arc', 'Arc/User Data'],
  ['Vivaldi', 'Vivaldi'],
  ['Chromium', 'Chromium'],
];

// Chromium stores times as microseconds since 1601; convert inside SQL because the raw
// value is too large for a JavaScript number.
const CHROMIUM_SQL = `
  SELECT target_path, current_path, total_bytes, tab_url, site_url, referrer,
         (CASE WHEN end_time > 0 THEN end_time ELSE start_time END) / 1000 - 11644473600000 AS at
  FROM downloads
  WHERE state = 1
  ORDER BY start_time DESC
  LIMIT 3000
`;

const QUARANTINE_AGENT_LABELS = {
  sharingd: 'AirDrop',
  'Google Chrome': 'Chrome',
  'Microsoft Edge': 'Edge',
  'Homebrew Cask': 'Homebrew',
};

function hostOf(...urls) {
  for (const u of urls) {
    if (!u) continue;
    try {
      const { hostname, protocol } = new URL(u);
      if (hostname && protocol.startsWith('http')) return hostname.replace(/^www\./, '');
    } catch {
      // not a URL, try the next one
    }
  }
  return '';
}

function chromiumDownloads(tmpDir, errors) {
  const out = [];
  let copyNo = 0;
  for (const [app, rel] of CHROMIUM_BROWSERS) {
    const root = path.join(APP_SUPPORT, rel);
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue; // browser not installed
    }
    let profileNames = {};
    try {
      const state = JSON.parse(fs.readFileSync(path.join(root, 'Local State'), 'utf8'));
      profileNames = state?.profile?.info_cache ?? {};
    } catch {
      // fall back to folder names
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const history = path.join(root, entry.name, 'History');
      if (!fs.existsSync(history)) continue;
      // The browser keeps its database locked while running, so read a copy.
      // On APFS the copy is an instant clone and takes no extra space.
      const copy = path.join(tmpDir, `history-${process.pid}-${copyNo++}.db`);
      try {
        fs.copyFileSync(history, copy, fs.constants.COPYFILE_FICLONE);
        if (fs.existsSync(`${history}-wal`)) {
          fs.copyFileSync(`${history}-wal`, `${copy}-wal`, fs.constants.COPYFILE_FICLONE);
        }
        const db = new DatabaseSync(copy);
        let rows;
        try {
          rows = db.prepare(CHROMIUM_SQL).all();
        } finally {
          db.close();
        }
        const profile = profileNames[entry.name]?.name || entry.name;
        for (const r of rows) {
          const file = r.target_path || r.current_path;
          if (!file) continue;
          out.push({
            path: file,
            app,
            profile,
            host: hostOf(r.tab_url, r.site_url, r.referrer),
            at: Number(r.at) || 0,
            size: Number(r.total_bytes) > 0 ? Number(r.total_bytes) : 0,
          });
        }
      } catch (err) {
        errors.push(`${app} (${entry.name}): ${err.message}`);
      } finally {
        for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(copy + suffix, { force: true });
      }
    }
  }
  return out;
}

function slackDownloads(errors) {
  const file = path.join(APP_SUPPORT, 'Slack', 'storage', 'root-state.json');
  if (!fs.existsSync(file)) return [];
  const out = [];
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [teamId, items] of Object.entries(state.downloads ?? {})) {
      const workspace = state.workspaces?.[teamId]?.name || state.teams?.[teamId]?.name || '';
      for (const item of Object.values(items ?? {})) {
        if (!item || item.downloadState !== 'completed' || !item.downloadPath) continue;
        out.push({
          path: item.downloadPath,
          app: 'Slack',
          profile: workspace,
          host: '',
          at: Number(item.endTime || item.startTime) || 0,
          size: 0,
        });
      }
    }
  } catch (err) {
    errors.push(`Slack: ${err.message}`);
  }
  return out;
}

/** Files in the download folders (two levels deep) that carry a macOS quarantine tag. */
function quarantinedFiles(folders, errors) {
  const candidates = [];
  const collect = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || /[\r\n]/.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isFile() || entry.isDirectory()) candidates.push(full);
      if (entry.isDirectory() && depth < 1 && !PACKAGE_EXTS.has(extOf(entry.name))) collect(full, depth + 1);
    }
  };
  for (const folder of folders) collect(folder, 0);

  const out = [];
  const line = /^(.*): ([0-9a-fA-F]{4};[0-9a-fA-F]*;[^;]*;.*)$/;
  for (let i = 0; i < candidates.length; i += 150) {
    // With two or more paths xattr prints "path: value" per file; /dev/null guarantees that.
    const chunk = [...candidates.slice(i, i + 150), '/dev/null'];
    const res = spawnSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', ...chunk], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.error) {
      errors.push(`Quarantine tags: ${res.error.message}`);
      return out;
    }
    for (const text of res.stdout.split('\n')) {
      const m = line.exec(text);
      if (!m) continue;
      const [, hexTime, agent] = m[2].split(';');
      out.push({
        path: m[1],
        app: QUARANTINE_AGENT_LABELS[agent] || agent || 'Other',
        profile: '',
        host: '',
        at: hexTime ? parseInt(hexTime, 16) * 1000 : 0,
        size: 0,
      });
    }
  }
  return out;
}

/** Rebuilds the downloads table. Returns { count, errors }. */
export function refreshDownloads(db, config) {
  const errors = [];
  const tmpDir = path.join(config.dataDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });

  // Order matters: app history knows the profile and source site, so it wins over the
  // generic quarantine tag when both describe the same file.
  const found = [
    ...chromiumDownloads(tmpDir, errors),
    ...slackDownloads(errors),
    ...quarantinedFiles(config.downloadFolders, errors),
  ];

  const byPath = new Map();
  for (const d of found) {
    const prev = byPath.get(d.path);
    if (!prev) byPath.set(d.path, d);
    else if (d.app === prev.app && d.at > prev.at) byPath.set(d.path, { ...d, profile: d.profile || prev.profile });
  }

  const insert = db.prepare(
    `INSERT INTO downloads (path, dir, name, ext, kind, app, profile, host, at, size, present)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM downloads');
    for (const d of byPath.values()) {
      let stat = null;
      try {
        stat = fs.statSync(d.path);
      } catch {
        // moved or deleted since it was downloaded
      }
      const name = path.basename(d.path);
      const ext = extOf(name);
      const isFolder = Boolean(stat?.isDirectory()) && !PACKAGE_EXTS.has(ext);
      const at = d.at || (stat ? Math.floor(stat.birthtimeMs) : 0);
      const size = stat && stat.isFile() ? stat.size : d.size;
      insert.run(d.path, path.dirname(d.path), name, ext, kindOf(ext, isFolder), d.app, d.profile, d.host, at, size, stat ? 1 : 0);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { count: byPath.size, errors };
}

function nameMatches(name, tokens) {
  const folded = fold(name);
  const squashed = squash(name);
  let words = null;
  return tokens.every((t) => {
    if (folded.includes(t) || squashed.includes(t)) return true;
    if (t.length < 4) return false;
    words ??= nameWords(name);
    const k = typoBudget(t);
    return words.some((w) => editDistance(t, w, k) <= k || (w.length > t.length && editDistance(t, w.slice(0, t.length), 1) <= 1));
  });
}

const countBy = (rows, key) => {
  const counts = {};
  for (const r of rows) counts[r[key]] = (counts[r[key]] || 0) + 1;
  return counts;
};

/** Newest-first download list, optionally filtered by name, source app and kind. */
export function queryDownloads(db, { q = '', app = '', kind = '', limit = 60, offset = 0 } = {}) {
  const started = performance.now();
  const tokens = tokenize(q);
  let rows = db.prepare('SELECT * FROM downloads ORDER BY at DESC').all();
  if (tokens.length) rows = rows.filter((r) => nameMatches(r.name, tokens));
  const apps = countBy(rows, 'app');
  if (app) rows = rows.filter((r) => r.app === app);
  const counts = countBy(rows, 'kind');
  if (kind) rows = rows.filter((r) => r.kind === kind);
  return {
    results: rows.slice(offset, offset + limit).map((r) => ({
      path: r.path,
      dir: r.dir,
      name: r.name,
      ext: r.ext,
      kind: r.kind,
      isDir: r.kind === 'folder',
      size: r.size,
      mtime: r.at,
      app: r.app,
      profile: r.profile,
      host: r.host,
      present: r.present === 1,
      match: tokens,
    })),
    total: rows.length,
    apps,
    counts,
    tookMs: Math.round((performance.now() - started) * 10) / 10,
  };
}
