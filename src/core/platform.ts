/** Everything that differs on Windows and is not about starting programs (see program.ts). */
import { realpathSync, renameSync, rmSync } from 'node:fs';
import { posix, win32 } from 'node:path';

export const WINDOWS = process.platform === 'win32';

/** A tool may spell one file `c:\w\a.ts` or `C:/w/a.ts`. Decided by shape, so transcripts read the same anywhere. */
export const uniformPath = (p: string): string => (/^[A-Za-z]:[\\/]/.test(p) ? p[0]!.toUpperCase() + p.slice(1).replaceAll('\\', '/') : p);

/**
 * Real path of something that exists. On Windows only the native call restores the case on disk and
 * expands 8.3 names, so that one folder has one spelling. It also turns a mapped or `subst` drive
 * into its target, where cmd.exe could not run: then the drive letter stays.
 */
export function realPath(p: string): string {
  const plain = realpathSync(p);
  if (!WINDOWS) return plain;
  try {
    const native = realpathSync.native(p);
    if (win32.parse(native).root.toLowerCase() === win32.parse(plain).root.toLowerCase()) return native;
  } catch {
    // Some virtual drives do not support the native call.
  }
  return plain.replace(/^[a-z]:/, (d) => d.toUpperCase());
}

/**
 * Is `path` the root or below it? Both absolute and normalised. `exact` is for two real paths: a
 * Windows folder can be case-sensitive, so `Repo` and `repo` may be two folders.
 */
export function inside(root: string, path: string, opts: { exact?: boolean; windows?: boolean } = {}): boolean {
  const { exact = false, windows = WINDOWS } = opts;
  const { sep } = windows ? win32 : posix;
  const key = (s: string): string => (windows && !exact ? s.toLowerCase() : s);
  const base = key(root);
  const target = key(path);
  return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep);
}

const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Atomic replace. Windows refuses it while a virus scanner or another hook has the target open, so wait up to half a second. */
export function replaceFile(tmp: string, target: string): void {
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, target);
      return;
    } catch (e) {
      if (!WINDOWS || i >= 8 || !BUSY.has((e as NodeJS.ErrnoException).code ?? '')) {
        rmSync(tmp, { force: true });
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(100, 5 * 2 ** i));
    }
  }
}

/** For text we only read. Windows PowerShell 5.1 writes a BOM, and UTF-16 for `>`; JSON.parse accepts neither. */
export function decodeText(buf: Buffer): string {
  const text = buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le') : buf.toString('utf8');
  return text.replace(/^\uFEFF/, '');
}

/** For text we write back: anything but UTF-8 would be destroyed by the round trip. */
export function decodeUtf8(buf: Buffer, name: string): string {
  const text = buf.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(buf)) throw new Error(`${name} is not UTF-8 (PowerShell 5.1 writes UTF-16); save it as UTF-8 first (nothing was changed)`);
  return text;
}

export const toLf = (s: string): string => s.replaceAll('\r\n', '\n');
/** `text` (with \n) in the line endings that `like` uses, so that a CRLF checkout does not look modified. */
export const withEolOf = (like: string, text: string): string => (/^[^\n]*\r\n/.test(like) ? text.replaceAll('\n', '\r\n') : text);
