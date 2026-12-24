// Text helpers shared by the scanner and the search code. Both sides must normalise
// names the same way, otherwise a query would not line up with what was indexed.

/** Lowercase and strip accents: "März" -> "marz". */
export const fold = (s) => s.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();

/** Folded with every separator removed: "Tax_Return 2024.pdf" -> "taxreturn2024pdf". */
export const squash = (s) => fold(s).replace(/[^\p{L}\p{N}]+/gu, '');

/** Splits a query into folded, de-duplicated tokens. */
export function tokenize(query) {
  return [...new Set(fold(query).split(/[^\p{L}\p{N}]+/u).filter(Boolean))].slice(0, 8);
}

/** Lowercased extension without the dot, or '' when the name has none. */
export function extOf(name) {
  const i = name.lastIndexOf('.');
  if (i <= 0 || i === name.length - 1 || name.length - i > 20) return ''; // ".photoslibrary" is 14
  return name.slice(i + 1).toLowerCase();
}

/** What gets stored in the full-text index for a name. */
export function haystack(name) {
  return `${name.normalize('NFC')} ${squash(name)}`;
}

const CAMEL = /(?<=\p{Ll})(?=\p{Lu})|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u;
const usable = (w) => w.length >= 3 && w.length <= 24 && !/\p{N}/u.test(w);

/**
 * The words of a file name, used as the spelling-correction vocabulary.
 * "InvoiceMarch_2024.pdf" -> ["invoice", "march", "invoicemarch", "pdf"]
 */
export function nameWords(name) {
  const out = [];
  for (const part of name.split(/[^\p{L}\p{N}]+/u)) {
    if (!part) continue;
    const pieces = part.split(CAMEL);
    for (const piece of pieces) {
      const w = fold(piece);
      if (usable(w)) out.push(w);
    }
    if (pieces.length > 1) {
      const whole = fold(part);
      if (usable(whole)) out.push(whole);
    }
  }
  return out;
}

const MAX_LEN = 30;
const rowA = new Uint16Array(MAX_LEN + 2);
const rowB = new Uint16Array(MAX_LEN + 2);
const rowC = new Uint16Array(MAX_LEN + 2);

/**
 * Edit distance where a swap of two neighbouring letters counts as one edit
 * ("invioce" -> "invoice" is 1). Returns max + 1 as soon as the distance exceeds max.
 */
export function editDistance(a, b, max) {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  if (la > MAX_LEN || lb > MAX_LEN) return a === b ? 0 : max + 1;
  let prev2 = rowA;
  let prev = rowB;
  let cur = rowC;
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    cur[0] = i;
    let best = i;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const bj = b.charCodeAt(j - 1);
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ai === bj ? 0 : 1));
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bj) {
        v = Math.min(v, prev2[j - 2] + 1);
      }
      cur[j] = v;
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    const spare = prev2;
    prev2 = prev;
    prev = cur;
    cur = spare;
  }
  return prev[lb];
}

/** How many typos to forgive for a query token of this length. */
export const typoBudget = (token) => (token.length <= 7 ? 1 : 2);

/** [lo, hi) bounds on `dir` that select everything below a directory. */
export function subtreeRange(dir) {
  const lo = dir.endsWith('/') ? dir : `${dir}/`;
  return [lo, `${lo.slice(0, -1)}0`]; // '0' is the character right after '/'
}

export const joinPath = (dir, name) => (dir.endsWith('/') ? dir + name : `${dir}/${name}`);
