// Small preview images for the result list, made with the tools macOS ships
// (sips for pictures, Quick Look for video and PDF) and cached on disk.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const SIZE = 160;
const MAX_PARALLEL = 3;
const KEEP_DAYS = 30;
const SIPS_EXTS = new Set('jpg jpeg png gif heic heif bmp tiff tif webp psd avif'.split(' '));
export const THUMB_KINDS = new Set(['image', 'video', 'pdf']);

const run = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 12_000 }, (err) => (err ? reject(err) : resolve()));
  });

export function createThumbnailer(dataDir) {
  const cacheDir = path.join(dataDir, 'thumbs');
  fs.mkdirSync(cacheDir, { recursive: true });

  // Drop previews nobody has asked for in a while.
  const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
  for (const name of fs.readdirSync(cacheDir)) {
    const file = path.join(cacheDir, name);
    try {
      if (fs.statSync(file).atimeMs < cutoff) fs.rmSync(file, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  const failed = new Set();
  const inFlight = new Map();
  const waiting = [];
  let active = 0;

  const next = () => {
    if (active >= MAX_PARALLEL || !waiting.length) return;
    active++;
    const job = waiting.shift();
    job().finally(() => {
      active--;
      next();
    });
  };

  async function generate(file, ext, target) {
    if (SIPS_EXTS.has(ext)) {
      try {
        await run('/usr/bin/sips', ['-Z', String(SIZE), '-s', 'format', 'png', file, '--out', target]);
        if (fs.existsSync(target)) return;
      } catch {
        // fall through to Quick Look
      }
    }
    const work = fs.mkdtempSync(path.join(cacheDir, 'ql-'));
    try {
      await run('/usr/bin/qlmanage', ['-t', '-s', String(SIZE), '-o', work, file]);
      const made = fs.readdirSync(work).find((n) => n.endsWith('.png'));
      if (!made) throw new Error('Quick Look produced no preview');
      fs.renameSync(path.join(work, made), target);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  /** Resolves to the cached PNG path, or null when no preview can be made. */
  return function thumbnail(file, ext, version) {
    const key = crypto.createHash('sha1').update(`${file}\u0000${version}`).digest('hex').slice(0, 24);
    const target = path.join(cacheDir, `${key}.png`);
    if (fs.existsSync(target)) return Promise.resolve(target);
    if (failed.has(key)) return Promise.resolve(null);
    if (inFlight.has(key)) return inFlight.get(key);

    const promise = new Promise((resolve) => {
      waiting.push(() =>
        generate(file, ext, target).then(
          () => resolve(target),
          () => {
            failed.add(key);
            resolve(null);
          },
        ),
      );
      next();
    }).finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
    return promise;
  };
}
