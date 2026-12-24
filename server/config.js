import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_NAME = 'bhavishya-file-search';
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEV_PORT = 47822;

const DEFAULTS = {
  port: 47821,
  idleMinutes: 30,
  roots: ['~'],
  includeHidden: false,
  excludeNames: ['node_modules'],
  excludePaths: ['~/Library'],
  downloadFolders: ['~/Downloads'],
  // Read Chrome / Edge / Slack download history. Tests switch this off.
  collectDownloads: true,
};

export function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

const absolute = (p) => path.resolve(expandHome(String(p)));

/**
 * Reads config.json (or $BFS_CONFIG) and returns it with every path made absolute.
 * $BFS_DATA_DIR and $BFS_PORT override the file, which is how the tests isolate themselves.
 */
export function loadConfig(overrides = {}) {
  const file = process.env.BFS_CONFIG || path.join(PROJECT_ROOT, 'config.json');
  let fromFile = {};
  if (fs.existsSync(file)) {
    try {
      fromFile = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`Could not read ${file}: ${err.message}`);
    }
  }
  const raw = { ...DEFAULTS, ...fromFile, ...overrides };
  const dataDir = absolute(overrides.dataDir || process.env.BFS_DATA_DIR || path.join(PROJECT_ROOT, 'data'));
  const port = Number(process.env.BFS_PORT || raw.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Invalid port in ${file}: ${raw.port}`);
  }
  return {
    port,
    idleMinutes: Number(raw.idleMinutes) || DEFAULTS.idleMinutes,
    roots: [...new Set(raw.roots.map(absolute))],
    includeHidden: Boolean(raw.includeHidden),
    excludeNames: raw.excludeNames.map(String),
    // The index itself changes on every scan, so never index the data folder.
    excludePaths: [...new Set([...raw.excludePaths.map(absolute), dataDir])],
    downloadFolders: raw.downloadFolders.map(absolute),
    collectDownloads: Boolean(raw.collectDownloads),
    dataDir,
  };
}
