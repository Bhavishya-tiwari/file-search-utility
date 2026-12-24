#!/usr/bin/env node
// bhavishya-file-search: starts the local search server if needed, refreshes the index
// in the background and opens the dashboard in the browser.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { APP_NAME, PROJECT_ROOT, loadConfig } from '../server/config.js';

const HELP = `Usage:
  ${APP_NAME} [keywords...]        open the dashboard, searching for the keywords
  ${APP_NAME} -d [keywords...]     open the recent-downloads view (Chrome, Edge, Slack, ...)

Options:
  -d, --downloads   start on the recent-downloads view
      --no-open     start and refresh the index, but do not open the browser
      --status      show whether the server is running and how big the index is
      --rescan      refresh the index now
      --stop        stop the background server
      --restart     stop it and start it again
  -h, --help        show this help

Spelling can be a little off: "invioce march" still finds "Invoice_March.pdf".
Use -- before keywords that start with a dash.`;

function parseArgs(argv) {
  const flags = new Set();
  const words = [];
  let literal = false;
  for (const arg of argv) {
    if (literal || !arg.startsWith('-') || arg === '-') words.push(arg);
    else if (arg === '--') literal = true;
    else if (arg === '-d') flags.add('--downloads');
    else if (arg === '-h') flags.add('--help');
    else flags.add(arg);
  }
  return { flags, query: words.join(' ').trim() };
}

const KNOWN = ['--downloads', '--no-open', '--status', '--rescan', '--stop', '--restart', '--help'];

let config;
try {
  config = loadConfig();
} catch (err) {
  fail(err.message);
}
const base = `http://127.0.0.1:${config.port}`;

function fail(message) {
  console.error(`${APP_NAME}: ${message}`);
  process.exit(1);
}

async function request(route, { method = 'GET', timeout = 2000 } = {}) {
  const res = await fetch(base + route, {
    method,
    signal: AbortSignal.timeout(timeout),
    ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
  });
  return res.json();
}

/** 'up' when our server answers, 'down' when nothing listens, 'foreign' when something else does. */
async function probe() {
  try {
    const body = await request('/api/health', { timeout: 800 });
    return body?.app === APP_NAME ? 'up' : 'foreign';
  } catch (err) {
    return err?.cause?.code === 'ECONNREFUSED' || err?.name === 'TimeoutError' ? 'down' : 'foreign';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ensureServer() {
  const state = await probe();
  if (state === 'up') return false;
  if (state === 'foreign') {
    fail(`port ${config.port} is used by another program. Change "port" in ${path.join(PROJECT_ROOT, 'config.json')}.`);
  }
  if (!fs.existsSync(path.join(PROJECT_ROOT, 'web', 'dist', 'index.html'))) {
    fail(`the dashboard has not been built. Run: cd "${PROJECT_ROOT}" && npm run setup`);
  }
  fs.mkdirSync(config.dataDir, { recursive: true });
  const logFile = path.join(config.dataDir, 'server.log');
  if (fs.existsSync(logFile) && fs.statSync(logFile).size > 2 * 1024 * 1024) fs.rmSync(logFile);
  const out = fs.openSync(logFile, 'a');
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', path.join(PROJECT_ROOT, 'server', 'index.js')],
    { cwd: PROJECT_ROOT, detached: true, stdio: ['ignore', out, out] },
  );
  child.unref();
  fs.closeSync(out);
  for (let i = 0; i < 80; i++) {
    await sleep(100);
    if ((await probe()) === 'up') return true;
  }
  return fail(`the server did not start. See ${logFile}`);
}

async function stopServer() {
  if ((await probe()) !== 'up') return false;
  await request('/api/shutdown', { method: 'POST' }).catch(() => {});
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    if ((await probe()) === 'down') return true;
  }
  return fail('the server did not stop in time.');
}

const count = (n) => Number(n || 0).toLocaleString('en-US');

function describe(status) {
  const lines = [`Index: ${count(status.total)} items under ${status.roots.join(', ')}`];
  if (status.scanning) lines.push(`Refreshing now: ${count(status.progress?.items)} items checked so far`);
  else if (status.lastScan) {
    const s = status.lastScan;
    lines.push(
      `Last refresh: ${new Date(s.finishedAt).toLocaleString()} (${(s.durationMs / 1000).toFixed(1)} s, +${count(s.added)} / -${count(s.removed)}, ${count(s.downloads)} downloads)`,
    );
  } else lines.push('Not scanned yet.');
  if (status.error) lines.push(`Last scan error: ${status.error}`);
  return lines.join('\n');
}

async function main() {
  const { flags, query } = parseArgs(process.argv.slice(2));
  const unknown = [...flags].filter((f) => !KNOWN.includes(f));
  if (unknown.length) fail(`unknown option ${unknown[0]}\n\n${HELP}`);
  if (flags.has('--help')) return console.log(HELP);

  if (flags.has('--stop')) {
    return console.log((await stopServer()) ? 'Stopped.' : 'The server was not running.');
  }
  if (flags.has('--status')) {
    if ((await probe()) !== 'up') return console.log('The server is not running. The index is kept on disk and is used again on the next start.');
    return console.log(`Running at ${base}\n${describe(await request('/api/status'))}`);
  }
  if (flags.has('--restart')) await stopServer();

  await ensureServer();
  const rescan = await request('/api/rescan', { method: 'POST' });
  if (flags.has('--rescan')) {
    return console.log(rescan.scanning ? 'Refreshing the index in the background.' : 'The index was refreshed a moment ago.');
  }

  const params = new URLSearchParams();
  if (flags.has('--downloads')) params.set('view', 'downloads');
  if (query) params.set('q', query);
  const url = `${base}/${params.size ? `?${params}` : ''}`;
  const status = await request('/api/status');
  console.log(`${url}\n${describe(status)}`);
  if (status.total === 0) console.log('First run: building the index. Results appear in the dashboard as they are found.');
  if (!flags.has('--no-open')) execFile('/usr/bin/open', [url], (err) => err && fail(`could not open the browser: ${err.message}`));
}

main().catch((err) => fail(err.message));
