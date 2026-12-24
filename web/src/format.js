export const KIND_LABELS = {
  image: 'Images',
  video: 'Video',
  audio: 'Music',
  sheet: 'Spreadsheets',
  pdf: 'PDFs',
  doc: 'Documents',
  folder: 'Folders',
  archive: 'Archives',
  app: 'Apps',
  code: 'Code',
  other: 'Other',
};

export const KIND_ORDER = Object.keys(KIND_LABELS);

const number = new Intl.NumberFormat('en-US');
export const count = (n) => number.format(n || 0);

export function fileSize(bytes) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const dateFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const dateTimeFormat = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

export function relativeTime(ms, now = Date.now()) {
  if (!ms) return '';
  const minutes = Math.floor((now - ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return days === 1 ? 'yesterday' : `${days} days ago`;
  return dateFormat.format(ms);
}

export const fullTime = (ms) => (ms ? dateTimeFormat.format(ms) : '');

/** /Users/me/Documents -> ~/Documents */
export function tildify(path, home) {
  if (!home || !path) return path;
  if (path === home) return '~';
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Splits a name into plain and highlighted pieces for the matched tokens. */
export function highlight(name, tokens) {
  if (!tokens?.length) return [{ text: name, hit: false }];
  const lower = name.toLowerCase();
  const marks = new Uint8Array(name.length);
  for (const token of tokens) {
    if (lower.length !== name.length) break; // rare case-mapping mismatch, skip highlighting
    let from = 0;
    for (;;) {
      const at = lower.indexOf(token, from);
      if (at === -1) break;
      marks.fill(1, at, at + token.length);
      from = at + token.length;
    }
  }
  const parts = [];
  let start = 0;
  for (let i = 1; i <= name.length; i++) {
    if (i === name.length || marks[i] !== marks[start]) {
      parts.push({ text: name.slice(start, i), hit: marks[start] === 1 });
      start = i;
    }
  }
  return parts;
}

export async function api(path, { body, signal } = {}) {
  let res;
  try {
    res = await fetch(path, {
      signal,
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw Object.assign(new Error('The search server is not running.'), { offline: true });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
  return data;
}
