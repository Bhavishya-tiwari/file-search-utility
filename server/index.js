// The local server behind the dashboard: JSON API plus the built React app.
// It listens on 127.0.0.1 only and shuts itself down after a period without use.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { APP_NAME, DEV_PORT, PROJECT_ROOT, loadConfig } from './config.js';
import { getMeta, openDb } from './db.js';
import { queryDownloads } from './downloads.js';
import { ALL_KINDS, kindOf } from './kinds.js';
import { Searcher } from './search.js';
import { extOf } from './text.js';
import { THUMB_KINDS, createThumbnailer } from './thumbs.js';

const config = loadConfig();
const HOME = os.homedir();
const DIST = path.join(PROJECT_ROOT, 'web', 'dist');
const MIN_RESCAN_GAP_MS = 10_000;

const log = (...args) => console.log(new Date().toISOString(), ...args);

const db = openDb(config.dataDir);
const searcher = new Searcher(db, HOME);
searcher.loadVocabulary();
const thumbnail = createThumbnailer(config.dataDir);

const startedAt = Date.now();
let lastActivity = Date.now();
const scan = { running: false, progress: null, last: getMeta(db, 'last_scan'), error: null };

function startScan() {
  if (scan.running) return false;
  scan.running = true;
  scan.error = null;
  scan.progress = { phase: 'downloads', dirs: 0, items: 0, added: 0, removed: 0, updated: 0 };
  const worker = new Worker(new URL('./scan-worker.js', import.meta.url), { workerData: { config } });
  let changes = 0;
  worker.on('message', (msg) => {
    if (msg.type === 'progress') {
      scan.progress = msg.data;
      const now = msg.data.added + msg.data.removed + msg.data.updated;
      if (now !== changes) searcher.invalidate(); // new rows were committed
      changes = now;
    } else if (msg.type === 'done') {
      scan.last = msg.data;
      log(`scan finished in ${msg.data.durationMs} ms: ${msg.data.total} items, +${msg.data.added} -${msg.data.removed}`);
      for (const e of msg.data.downloadErrors) log('download history:', e);
    }
  });
  worker.on('error', (err) => {
    scan.error = err.message || String(err);
    log('scan failed:', err.stack || err);
  });
  worker.on('exit', () => {
    scan.running = false;
    scan.progress = null;
    searcher.invalidate();
    searcher.loadVocabulary();
  });
  return true;
}

// ---------------------------------------------------------------- request guards

const allowedHosts = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`]);
const allowedOrigins = new Set(
  [config.port, DEV_PORT].flatMap((p) => [`http://127.0.0.1:${p}`, `http://localhost:${p}`]),
);

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(Object.assign(new Error('Body is not valid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/** Only paths that are in the index or the download list may be opened or previewed. */
function isKnownPath(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  if (db.prepare('SELECT 1 FROM files WHERE dir = ? AND name = ?').get(path.dirname(file), path.basename(file))) return true;
  return Boolean(db.prepare('SELECT 1 FROM downloads WHERE path = ?').get(file));
}

const clampInt = (value, fallback, min, max) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

// ---------------------------------------------------------------- API

async function api(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  const params = url.searchParams;

  if (req.method === 'POST') {
    // A web page on another origin must not be able to drive this server. Browsers always
    // send Origin on cross-site POSTs, and a JSON content type cannot be sent cross-site
    // without a CORS preflight, which this server never approves.
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.has(origin)) return send(res, 403, { error: 'Cross-origin request refused' });
    if (!(req.headers['content-type'] || '').startsWith('application/json')) {
      return send(res, 415, { error: 'Send JSON' });
    }
  } else if (req.method !== 'GET') {
    return send(res, 405, { error: 'Method not allowed' });
  }

  // Status polling and previews do not count as "the user is still here".
  if (!['GET /api/health', 'GET /api/status', 'GET /api/thumb'].includes(route)) lastActivity = Date.now();

  switch (route) {
    case 'GET /api/health':
      return send(res, 200, { app: APP_NAME, pid: process.pid, startedAt });

    case 'GET /api/status': {
      const total = db.prepare('SELECT count(*) AS n FROM files').get().n;
      return send(res, 200, {
        app: APP_NAME,
        home: HOME,
        roots: config.roots,
        kinds: ALL_KINDS,
        total,
        scanning: scan.running,
        progress: scan.progress,
        lastScan: scan.last,
        error: scan.error,
        idleMinutes: config.idleMinutes,
      });
    }

    case 'GET /api/search': {
      const kind = params.get('kind') || '';
      if (kind && !ALL_KINDS.includes(kind)) return send(res, 400, { error: `Unknown kind: ${kind}` });
      const inDir = params.get('in') || '';
      if (inDir && !path.isAbsolute(inDir)) return send(res, 400, { error: '"in" must be an absolute path' });
      return send(
        res,
        200,
        searcher.search({
          q: (params.get('q') || '').slice(0, 200),
          kind,
          inDir: inDir.length > 1 ? inDir.replace(/\/+$/, '') : inDir,
          limit: clampInt(params.get('limit'), 60, 1, 500),
          offset: clampInt(params.get('offset'), 0, 0, 100_000),
        }),
      );
    }

    case 'GET /api/downloads':
      return send(
        res,
        200,
        queryDownloads(db, {
          q: (params.get('q') || '').slice(0, 200),
          app: params.get('app') || '',
          kind: params.get('kind') || '',
          limit: clampInt(params.get('limit'), 60, 1, 500),
          offset: clampInt(params.get('offset'), 0, 0, 100_000),
        }),
      );

    case 'GET /api/thumb': {
      const file = params.get('path') || '';
      const ext = extOf(path.basename(file));
      if (!isKnownPath(file) || !THUMB_KINDS.has(kindOf(ext, false))) return send(res, 404, { error: 'No preview' });
      const png = await thumbnail(file, ext, params.get('v') || '');
      if (!png) return send(res, 404, { error: 'No preview' });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=604800, immutable' });
      return fs.createReadStream(png).on('error', () => res.destroy()).pipe(res);
    }

    case 'POST /api/reveal': {
      const body = await readJson(req);
      if (!isKnownPath(body.path)) return send(res, 404, { error: 'That path is not in the index.' });
      if (!fs.existsSync(body.path)) {
        startScan(); // the index is stale, refresh it
        return send(res, 410, { error: 'That file is no longer there. Refreshing the index.' });
      }
      // "open -R" shows the item selected inside its parent folder in Finder.
      const args = body.open ? [body.path] : ['-R', body.path];
      return execFile('/usr/bin/open', args, (err) => {
        if (err) return send(res, 500, { error: `Finder could not open it: ${err.message.trim()}` });
        return send(res, 200, { ok: true });
      });
    }

    case 'POST /api/rescan': {
      await readJson(req);
      const recent = scan.last && Date.now() - scan.last.finishedAt < MIN_RESCAN_GAP_MS;
      const started = recent ? false : startScan();
      return send(res, 200, { started, scanning: scan.running });
    }

    case 'POST /api/shutdown':
      await readJson(req);
      send(res, 200, { ok: true });
      return shutdown('requested');

    default:
      return send(res, 404, { error: 'Not found' });
  }
}

// ---------------------------------------------------------------- static files

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.map': 'application/json',
  '.woff2': 'font/woff2',
};

function serveStatic(res, pathname) {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) {
    return send(res, 503, 'The dashboard has not been built yet. Run "npm run build" in the project folder.');
  }
  let file = path.join(DIST, path.normalize(decodeURIComponent(pathname)));
  if (!file.startsWith(DIST + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    file = path.join(DIST, 'index.html');
  }
  const isAsset = file.includes(`${path.sep}assets${path.sep}`);
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': isAsset ? 'public, max-age=31536000, immutable' : 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(file).pipe(res);
}

// ---------------------------------------------------------------- lifecycle

const server = http.createServer((req, res) => {
  // Checking Host stops a malicious site from reaching this server through DNS rebinding.
  if (!allowedHosts.has(req.headers.host)) return send(res, 403, { error: 'Forbidden host' });
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host}`);
  } catch {
    return send(res, 400, { error: 'Bad request' });
  }
  if (!url.pathname.startsWith('/api/')) {
    if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
    try {
      return serveStatic(res, url.pathname);
    } catch {
      return send(res, 400, { error: 'Bad request' });
    }
  }
  return api(req, res, url).catch((err) => {
    if (!err.status) log('request failed:', req.method, url.pathname, err.stack || err);
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'Internal error' });
    else res.destroy();
  });
});

let stopping = false;
function shutdown(reason) {
  if (stopping) return;
  stopping = true;
  log(`stopping (${reason})`);
  server.close(() => {
    try {
      db.close();
    } catch {
      // already closed
    }
    process.exit(0);
  });
  server.closeAllConnections();
  setTimeout(() => process.exit(0), 3000).unref();
}

setInterval(() => {
  if (!scan.running && Date.now() - lastActivity > config.idleMinutes * 60_000) shutdown('idle');
}, 30_000).unref();

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') log(`port ${config.port} is already in use; change "port" in config.json`);
  else log('server error:', err.stack || err);
  process.exit(1);
});

server.listen(config.port, '127.0.0.1', () => {
  log(`${APP_NAME} listening on http://127.0.0.1:${config.port} (pid ${process.pid})`);
});
