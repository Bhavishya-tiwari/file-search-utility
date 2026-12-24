// Name search over the index.
//
//   1. Exact stage: every query token must appear somewhere in the name (substring,
//      ignoring case, accents and separators). Served by the trigram index.
//   2. Typo stage, only when stage 1 finds little: each token is compared with the
//      vocabulary of words that occur in file names, the closest words are substituted,
//      and the query is run again ("invioce" -> "invoice").
//
// Candidates are then ranked in JavaScript.

import { PRIORITY_KINDS } from './kinds.js';
import { editDistance, fold, joinPath, squash, subtreeRange, tokenize, typoBudget } from './text.js';

const CANDIDATE_CAP = 4000;
const FUZZY_BELOW = 12; // run the typo stage when the exact stage finds fewer than this
const COLUMNS = 'f.id, f.dir, f.name, f.ext, f.kind, f.is_dir, f.size, f.mtime, f.repo';
const PRIORITY = new Set(PRIORITY_KINDS);
const DAY = 86_400_000;

const phrase = (token) => `"${token.replace(/"/g, '""')}"`;
const escapeLike = (s) => s.replace(/[\\%_]/g, '\\$&');
const isWordChar = (ch) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

export class Searcher {
  constructor(db, home = '') {
    this.db = db;
    this.homeDepth = home ? home.split('/').length : 0;
    this.statements = new Map();
    this.cache = new Map();
    this.wordsByLength = new Map();
    this.wordCounts = new Map();
    this.kindTotals = null;
  }

  /** Call after the index changed. */
  invalidate() {
    this.cache.clear();
    this.kindTotals = null;
  }

  loadVocabulary() {
    const byLength = new Map();
    const counts = new Map();
    for (const { word, n } of this.db.prepare('SELECT word, n FROM words').iterate()) {
      if (!byLength.has(word.length)) byLength.set(word.length, []);
      byLength.get(word.length).push(word);
      counts.set(word, n);
    }
    this.wordsByLength = byLength;
    this.wordCounts = counts;
  }

  search({ q = '', kind = '', inDir = '', limit = 60, offset = 0 } = {}) {
    const started = performance.now();
    const tokens = tokenize(q);
    const done = (body) => ({ ...body, tookMs: Math.round((performance.now() - started) * 10) / 10 });
    if (!tokens.length) return done(this.#recent({ kind, inDir, limit, offset }));

    const key = `${tokens.join(' ')}\u0000${inDir}`;
    let entry = this.cache.get(key);
    if (!entry) {
      entry = this.#run(tokens, inDir, '');
      this.cache.set(key, entry);
      if (this.cache.size > 30) this.cache.delete(this.cache.keys().next().value);
    }

    let list = entry.ranked;
    let capped = entry.capped;
    if (kind) {
      if (entry.capped) {
        // The unfiltered candidate list was cut off, so ask the database for this kind alone.
        const narrowed = this.#run(tokens, inDir, kind);
        list = narrowed.ranked;
        capped = narrowed.capped;
      } else {
        list = list.filter((r) => r.kind === kind);
        capped = false;
      }
    }
    return done({
      results: list.slice(offset, offset + limit),
      total: list.length,
      capped,
      counts: entry.counts,
      countsCapped: entry.capped,
      corrections: entry.corrections,
    });
  }

  #prepare(sql) {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
      if (this.statements.size > 200) this.statements.delete(this.statements.keys().next().value);
    }
    return stmt;
  }

  /** Rows whose name matches the full-text expression and contains every short token. */
  #candidates({ fts, short, inDir, kind }) {
    const where = [];
    const params = [];
    let sql = `SELECT ${COLUMNS} FROM files f`;
    if (fts) {
      sql = `SELECT ${COLUMNS} FROM files_fts JOIN files f ON f.id = files_fts.rowid`;
      where.push('files_fts MATCH ?');
      params.push(fts);
    }
    // The trigram index cannot answer tokens under three characters; LIKE covers those.
    for (const token of short) {
      where.push("f.name LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(token)}%`);
    }
    if (inDir) {
      where.push('(f.dir = ? OR (f.dir >= ? AND f.dir < ?))');
      params.push(inDir, ...subtreeRange(inDir));
    }
    if (kind) {
      where.push('f.kind = ?');
      params.push(kind);
    }
    sql += ` WHERE ${where.join(' AND ')} ORDER BY f.repo, f.mtime DESC LIMIT ${CANDIDATE_CAP}`;
    return this.#prepare(sql).all(...params);
  }

  #run(tokens, inDir, kind) {
    const long = tokens.filter((t) => t.length >= 3);
    const short = tokens.filter((t) => t.length < 3);
    const now = Date.now();
    const queryText = tokens.join(' ');

    const exact = this.#candidates({ fts: long.map(phrase).join(' AND ') || null, short, inDir, kind });
    let capped = exact.length >= CANDIDATE_CAP;
    const ranked = exact.map((row) => this.#result(row, tokens, queryText, now, false));
    const corrections = {};

    if (exact.length < FUZZY_BELOW) {
      const alternatives = new Map();
      for (const token of long) {
        const words = this.#closeWords(token);
        if (words.length) alternatives.set(token, words);
      }
      if (alternatives.size) {
        const fts = long
          .map((t) => (alternatives.has(t) ? `(${[t, ...alternatives.get(t)].map(phrase).join(' OR ')})` : phrase(t)))
          .join(' AND ');
        const seen = new Set(exact.map((r) => r.id));
        const rows = this.#candidates({ fts, short, inDir, kind });
        capped ||= rows.length >= CANDIDATE_CAP;
        for (const row of rows) {
          if (seen.has(row.id)) continue;
          const folded = fold(row.name);
          const squashed = squash(row.name);
          const has = (w) => folded.includes(w) || squashed.includes(w);
          // Work out which spelling actually matched, for ranking and for the "showing
          // results for ..." hint.
          const used = tokens.map((t) => {
            if (has(t) || !alternatives.has(t)) return t;
            const word = alternatives.get(t).find(has);
            if (word) (corrections[t] ??= new Set()).add(word);
            return word || t;
          });
          ranked.push(this.#result(row, used, used.join(' '), now, true));
        }
      }
    }

    // Order: names that really contain the query before spelling guesses, and within each
    // group personal files before files inside git repositories, then by score.
    ranked.sort((a, b) => a.fuzzy - b.fuzzy || a.inRepo - b.inRepo || b.score - a.score || b.mtime - a.mtime);
    const counts = {};
    for (const r of ranked) counts[r.kind] = (counts[r.kind] || 0) + 1;
    return {
      ranked,
      capped,
      counts,
      corrections: Object.fromEntries(Object.entries(corrections).map(([t, set]) => [t, [...set]])),
    };
  }

  #result(row, tokens, queryText, now, fuzzy) {
    const folded = fold(row.name);
    const stem = row.ext && !row.is_dir ? folded.slice(0, -(row.ext.length + 1)) : folded;
    let score = 0;

    if (tokens.length) {
      if (stem === queryText || folded === queryText) score += 100;
      else if (folded.startsWith(tokens[0])) score += 40;
    }
    if (tokens.length > 1 && folded.includes(queryText)) score += 15;

    let matched = 0;
    for (const token of tokens) {
      const at = folded.indexOf(token);
      if (at === -1) continue; // matched through the separator-free form only
      matched += token.length;
      if (!isWordChar(folded[at - 1])) score += 12;
      else score += 4;
      if (!isWordChar(folded[at + token.length])) score += 4;
    }
    // Prefer names that are mostly the query over long names that merely contain it.
    score += 30 * Math.min(1, matched / Math.max(1, stem.length));

    if (PRIORITY.has(row.kind)) score += 12;
    else if (row.kind === 'folder') score += 10;
    else if (row.kind === 'archive' || row.kind === 'app') score += 4;

    score += 14 / (1 + Math.max(0, now - row.mtime) / (30 * DAY));
    const depth = row.dir.split('/').length - this.homeDepth;
    score -= Math.min(Math.max(depth, 0), 12) * 0.8;

    return {
      id: row.id,
      path: joinPath(row.dir, row.name),
      dir: row.dir,
      name: row.name,
      ext: row.ext,
      kind: row.kind,
      isDir: row.is_dir === 1,
      inRepo: row.repo === 1,
      size: row.size,
      mtime: row.mtime,
      match: tokens,
      fuzzy,
      score,
    };
  }

  /** Vocabulary words within a typo or two of the token, best first. */
  #closeWords(token) {
    if (token.length < 4) return [];
    const k = typoBudget(token);
    const found = [];
    for (const [length, words] of this.wordsByLength) {
      if (length < token.length - k) continue;
      const whole = length <= token.length + k;
      for (const word of words) {
        if (word.includes(token)) continue; // the exact stage already finds these
        let d = Infinity;
        if (whole) {
          const full = editDistance(token, word, k);
          // Two typos are only forgiven when the first letter is right; it cuts most noise.
          if (full <= k && !(full === 2 && word.charCodeAt(0) !== token.charCodeAt(0))) d = full;
        }
        if (d === Infinity && length > token.length) {
          // The token may be a misspelt beginning of a longer word: "scrensh" -> "screenshot".
          // Try the prefix at the token's length, one longer (a dropped letter) and one shorter.
          for (const cut of [token.length, token.length + 1, token.length - 1]) {
            if (editDistance(token, word.slice(0, cut), 1) <= 1) {
              d = 1.5;
              break;
            }
          }
        }
        if (d !== Infinity) found.push({ word, d });
      }
    }
    found.sort((a, b) => a.d - b.d || this.wordCounts.get(b.word) - this.wordCounts.get(a.word));
    const picked = [];
    for (const { word } of found) {
      // "invoices" adds nothing once "invoice" is in: the index matches substrings.
      if (picked.some((p) => word.includes(p))) continue;
      picked.push(word);
      if (picked.length === 5) break;
    }
    return picked;
  }

  /** No query: newest files first, with files outside git repositories ahead of the rest. */
  #recent({ kind, inDir, limit, offset }) {
    const where = [];
    const params = [];
    if (kind) {
      where.push('f.kind = ?');
      params.push(kind);
    } else {
      // The landing list: documents and media that are not part of a source tree.
      where.push(`f.kind IN (${PRIORITY_KINDS.map(() => '?').join(', ')}) AND f.repo = 0`);
      params.push(...PRIORITY_KINDS);
    }
    const scope = [];
    const scopeParams = [];
    if (inDir) {
      scope.push('(f.dir = ? OR (f.dir >= ? AND f.dir < ?))');
      scopeParams.push(inDir, ...subtreeRange(inDir));
    }
    const clause = `WHERE ${[...where, ...scope].join(' AND ')}`;
    const rows = this.#prepare(`SELECT ${COLUMNS} FROM files f ${clause} ORDER BY ${kind ? 'f.repo, ' : ''}f.mtime DESC LIMIT ? OFFSET ?`).all(
      ...params,
      ...scopeParams,
      limit,
      offset,
    );

    let counts;
    if (!inDir && this.kindTotals) counts = this.kindTotals;
    else {
      counts = {};
      const sql = `SELECT f.kind AS kind, count(*) AS n FROM files f ${scope.length ? `WHERE ${scope[0]}` : ''} GROUP BY f.kind`;
      for (const { kind: k, n } of this.#prepare(sql).all(...scopeParams)) counts[k] = n;
      if (!inDir) this.kindTotals = counts;
    }
    const total = kind
      ? counts[kind] || 0
      : this.#prepare(`SELECT count(*) AS n FROM files f ${clause}`).get(...params, ...scopeParams).n;
    const now = Date.now();
    return {
      results: rows.map((row) => this.#result(row, [], '', now, false)),
      total,
      capped: false,
      counts,
      countsCapped: false,
      corrections: {},
    };
  }
}
