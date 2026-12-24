import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig } from '../server/config.js';
import { openDb } from '../server/db.js';
import { runScan } from '../server/scanner.js';
import { Searcher } from '../server/search.js';
import { editDistance, nameWords, tokenize } from '../server/text.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bfs-test-')));
const root = path.join(tmp, 'home');
const config = loadConfig({
  roots: [root],
  dataDir: path.join(tmp, 'data'),
  excludeNames: ['node_modules'],
  excludePaths: [path.join(root, 'Library')],
  downloadFolders: [],
  collectDownloads: false,
});

const FILES = [
  'Documents/Invoice_March_2024.pdf',
  'Documents/tax_return_final.xlsx',
  'Documents/Résumé 2025.docx',
  'Documents/quarterly-budget.csv',
  'Pictures/holiday photo.JPG',
  'Pictures/Screenshot 2026-01-02 at 10.11.12.png',
  'Music/favourite_song.mp3',
  'Movies/WeddingVideo.mp4',
  'Work/project/node_modules/left-pad/index.js',
  'Work/project/README.md',
  'Work/project/.git/HEAD',
  'Work/project/fixtures/invoice_march.csv',
  'Work/project/fixtures/budget.csv',
  '.secret/hidden.pdf',
  'Library/Caches/cache.pdf',
  'Apps/Player.app/Contents/Info.plist',
  'Movies/iMovie Library.imovielibrary/internal/clip-cache.mov',
];

let db;
let searcher;
const names = (q, extra = {}) => searcher.search({ q, ...extra }).results.map((r) => r.name);

function rescan() {
  const summary = runScan(config);
  searcher.invalidate();
  searcher.loadVocabulary();
  return summary;
}

before(() => {
  for (const rel of FILES) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
  }
  db = openDb(config.dataDir);
  searcher = new Searcher(db, root);
  rescan();
});

after(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('text helpers', () => {
  assert.deepEqual(tokenize('  Tax-Return.xlsx  tax '), ['tax', 'return', 'xlsx']);
  assert.equal(editDistance('invioce', 'invoice', 2), 1);
  assert.equal(editDistance('budget', 'budgte', 2), 1);
  assert.equal(editDistance('holiday', 'invoice', 2), 3);
  assert.deepEqual(nameWords('WeddingVideo_2024.mp4'), ['wedding', 'video', 'weddingvideo']);
});

test('indexes files and folders, skipping hidden, excluded and package contents', () => {
  const all = db.prepare('SELECT name, kind FROM files').all();
  const byName = Object.fromEntries(all.map((r) => [r.name, r.kind]));
  assert.equal(byName['Invoice_March_2024.pdf'], 'pdf');
  assert.equal(byName['tax_return_final.xlsx'], 'sheet');
  assert.equal(byName['holiday photo.JPG'], 'image');
  assert.equal(byName['Documents'], 'folder');
  assert.equal(byName['Player.app'], 'app');
  assert.equal(byName['iMovie Library.imovielibrary'], 'other');
  for (const absent of ['hidden.pdf', 'cache.pdf', 'index.js', 'Info.plist', 'clip-cache.mov', 'node_modules', 'Library']) {
    assert.equal(byName[absent], undefined, `${absent} should not be indexed`);
  }
});

test('exact and substring matches', () => {
  assert.equal(names('invoice')[0], 'Invoice_March_2024.pdf');
  assert.equal(names('voice march')[0], 'Invoice_March_2024.pdf');
  assert.equal(names('tax xlsx')[0], 'tax_return_final.xlsx');
  assert.equal(names('documents')[0], 'Documents');
});

test('ignores separators, case and accents', () => {
  assert.equal(names('taxreturn')[0], 'tax_return_final.xlsx');
  assert.equal(names('HOLIDAYPHOTO')[0], 'holiday photo.JPG');
  assert.equal(names('resume')[0], 'Résumé 2025.docx');
  assert.equal(names('wedding video')[0], 'WeddingVideo.mp4');
});

test('tolerates typos and reports the correction', () => {
  const res = searcher.search({ q: 'invioce' });
  assert.equal(res.results[0].name, 'Invoice_March_2024.pdf');
  assert.equal(res.results[0].fuzzy, true);
  assert.deepEqual(res.corrections, { invioce: ['invoice'] });

  assert.equal(names('holyday')[0], 'holiday photo.JPG');
  assert.equal(names('budgte')[0], 'quarterly-budget.csv');
  assert.equal(names('favorite song')[0], 'favourite_song.mp3');
  assert.equal(names('scrensh')[0], 'Screenshot 2026-01-02 at 10.11.12.png');
  assert.equal(names('documnets folder')[0], undefined);
  assert.equal(names('quartrely budgte')[0], 'quarterly-budget.csv');
  assert.deepEqual(names('zzzzqqq'), []);
});

test('short tokens, kind filter and folder scope', () => {
  assert.equal(names('at 10')[0], 'Screenshot 2026-01-02 at 10.11.12.png');
  assert.deepEqual(names('', { kind: 'audio' }), ['favourite_song.mp3']);
  assert.deepEqual(names('20', { kind: 'pdf' }), ['Invoice_March_2024.pdf']);
  assert.deepEqual(names('photo', { inDir: path.join(root, 'Documents') }), []);
  assert.deepEqual(names('photo', { inDir: path.join(root, 'Pictures') }), ['holiday photo.JPG']);
  const recent = searcher.search({});
  // The landing list leaves out files that live inside a git repository.
  assert.equal(recent.total, 8);
  assert.ok(!recent.results.some((r) => r.inRepo));
  assert.equal(recent.counts.folder, 8);
  assert.equal(names('', { kind: 'doc' }).at(-1), 'README.md');
  assert.deepEqual(names('invoice march'), ['Invoice_March_2024.pdf', 'invoice_march.csv']);
  // A personal file beats an exact-name hit inside a repository.
  assert.deepEqual(names('budget'), ['quarterly-budget.csv', 'budget.csv']);
});

test('a rescan picks up added, renamed and deleted files and writes nothing when idle', () => {
  assert.deepEqual(
    (({ added, removed, updated }) => ({ added, removed, updated }))(rescan()),
    { added: 0, removed: 0, updated: 0 },
  );

  fs.writeFileSync(path.join(root, 'Documents/passport scan.pdf'), 'x');
  fs.renameSync(path.join(root, 'Music/favourite_song.mp3'), path.join(root, 'Music/renamed_track.mp3'));
  fs.rmSync(path.join(root, 'Pictures'), { recursive: true });
  const summary = rescan();
  assert.equal(summary.added, 2);
  assert.equal(summary.removed, 4); // old song name, Pictures and its two files

  assert.equal(names('passport')[0], 'passport scan.pdf');
  assert.equal(names('renamed track')[0], 'renamed_track.mp3');
  assert.deepEqual(names('favourite'), []);
  assert.deepEqual(names('holiday'), []);
  assert.deepEqual(names('screenshot'), []);
  const fts = db.prepare(`SELECT count(*) AS n FROM files_fts WHERE files_fts MATCH '"holiday"'`).get().n;
  assert.equal(fts, 0, 'deleted files must leave the full-text index too');
});
