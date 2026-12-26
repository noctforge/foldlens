/** File steps. Every path goes through `confine`, and nothing here follows a link out of the root. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, type Stats } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runInNewContext } from 'node:vm';
import { parseRange } from '../cli/recall.ts';
import { decodeText, inside, realPath, WINDOWS } from '../core/platform.ts';
import { redactKeepingLines } from '../core/redact.ts';
import { fmtBytes } from '../core/text.ts';
import { clip } from '../folders/shared.ts';
import type { Step } from './spec.ts';

const REGEX_TIMEOUT_MS = 1000;
const MAX_LINE = 1000;
const HASH_MAX_BYTES = 512 * 1024 * 1024;
const WALK_MAX_ENTRIES = 200_000;
const NAMES_SHOWN = 12;

/** `deadline` is a Date.now() value. Hashing and walking are synchronous, so they have to look themselves. */
export function checkTime(deadline: number): void {
  if (Date.now() >= deadline) throw new Error('skipped: the time for this batch is used up (raise "timeout_s", or run long commands on their own in the background)');
}

export interface StepOutput {
  title: string;
  body: string;
  failed: boolean;
  /** Fuller text than the body, archived because the body leaves something out. */
  full?: string;
}

/**
 * Real path of `p`, or an error if it is, or links to, anything outside `root` (itself from realPath).
 * The first check comes before any file access: on Windows, merely looking at `\\host\share` logs in there.
 */
export function confine(root: string, p: string): string {
  const refuse = (): never => {
    throw new Error(`"${clip(p, 120)}" is outside the allowed root`);
  };
  const path = resolve(root, p);
  if (p.includes('\0') || !inside(root, path)) refuse();
  let real: string;
  try {
    real = realPath(path);
  } catch (e) {
    throw new Error(`"${clip(p, 120)}": ${(e as NodeJS.ErrnoException).code === 'ENOENT' ? 'not found' : 'not accessible'}`);
  }
  if (!inside(root, real, { exact: true })) refuse();
  return real;
}

/** Opens a regular file by its real path. O_NOFOLLOW and O_NONBLOCK: a late swap for a link or a pipe fails. Windows has neither, so it looks again. */
function withFile<T>(real: string, use: (fd: number, st: Stats) => T): T {
  const fd = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
    if (WINDOWS && realPath(real) !== real) throw new Error('changed while it was opened');
    return use(fd, st);
  } finally {
    closeSync(fd);
  }
}

/**
 * Indices of the lines that match. The pattern comes from outside, and a bad one can backtrack for
 * years, so it runs under a V8 deadline.
 */
export function matchLines(pattern: string, flags: string, lines: string[], timeoutMs = REGEX_TIMEOUT_MS): number[] {
  try {
    const hits: unknown = runInNewContext('{ const re = new RegExp(pattern, flags); const out = []; for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) out.push(i); out.join(","); }', { pattern, flags, lines }, { timeout: timeoutMs });
    return hits === '' ? [] : String(hits).split(',').map(Number);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new Error('the pattern takes too long on this input: simplify it');
    throw new Error(`invalid pattern: ${String((e as Error).message).slice(0, 120)}`);
  }
}

export function readSlice(root: string, step: Extract<Step, { type: 'read_slice' }>, maxBytes: number): StepOutput {
  const text = withFile(confine(root, step.path), (fd, st) => {
    if (st.size > maxBytes) throw new Error(`${fmtBytes(st.size)} is too large to slice (limit ${fmtBytes(maxBytes)}): use an exec step such as ["sed","-n","1,80p",FILE]`);
    const buf = Buffer.alloc(st.size);
    let n = 0;
    for (let got = 1; got > 0 && n < buf.length; n += got) got = readSync(fd, buf, n, buf.length - n, n);
    const utf16 = buf[0] === 0xff && buf[1] === 0xfe;
    if (!utf16 && buf.subarray(0, 8192).includes(0)) throw new Error('binary file: use stat_summary');
    return decodeText(buf.subarray(0, n));
  });
  // The whole file, before slicing: a slice from the middle of a key would not look like one.
  const all = redactKeepingLines(text).split(/\r?\n/);
  if (all.length > 1 && all.at(-1) === '') all.pop();
  const numbered = (i: number, mark = ''): string => `${i + 1}${mark}\t${all[i]!}`;

  let title = `read_slice ${step.path}`;
  let picked: string[];
  if (step.match === undefined) {
    const [from, to] = parseRange(step.lines, all.length);
    title += ` lines ${from}-${to} of ${all.length}`;
    picked = Array.from({ length: to - from + 1 }, (_, k) => numbered(from - 1 + k));
  } else {
    const [from, to] = step.lines ? parseRange(step.lines, all.length) : [1, all.length];
    const hits = matchLines(step.match, step.ignore_case ? 'i' : '', all.slice(from - 1, to)).map((i) => i + from - 1);
    title += ` /${clip(step.match, 60)}/: ${hits.length} of ${to - from + 1} lines match`;
    const around = step.context ?? 0;
    const isHit = new Set(hits);
    const shown = [...new Set(hits.flatMap((h) => Array.from({ length: 2 * around + 1 }, (_, k) => h - around + k)))].filter((i) => i >= 0 && i < all.length).sort((a, b) => a - b);
    picked = shown.flatMap((i, k) => [...(around > 0 && k > 0 && shown[k - 1] !== i - 1 ? ['--'] : []), numbered(i, around > 0 && isHit.has(i) ? '*' : '')]);
  }
  const short = picked.map((l) => clip(l, MAX_LINE));
  const body = short.join('\n');
  const full = picked.join('\n');
  return { title, body, failed: false, ...(full === body ? {} : { full }) };
}

function describeFile(root: string, p: string, deadline: number): string {
  checkTime(deadline);
  const real = confine(root, p);
  try {
    return `${p}: directory, ${readdirSync(real).length} entries`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e;
  }
  return withFile(real, (fd, st) => {
    if (st.size > HASH_MAX_BYTES) return `${p}: ${st.size} bytes (too large to hash)`;
    const hash = createHash('sha256');
    const buf = Buffer.alloc(1 << 20);
    let lines = 0;
    let last = 10;
    let binary = false;
    for (let n = 0, at = 0; (n = readSync(fd, buf, 0, buf.length, at)) > 0; at += n) {
      checkTime(deadline);
      const part = buf.subarray(0, n);
      hash.update(part);
      if (at === 0) binary = part.subarray(0, 8192).includes(0);
      if (!binary) for (let i = part.indexOf(10); i >= 0; i = part.indexOf(10, i + 1)) lines++;
      last = part[n - 1]!;
    }
    if (last !== 10) lines++;
    return `${p}: ${binary ? 'binary' : `${lines} lines`}, ${st.size} bytes, sha256 ${hash.digest('hex').slice(0, 16)}`;
  });
}

export function statSummary(root: string, step: Extract<Step, { type: 'stat_summary' }>, deadline = Infinity): StepOutput {
  let failures = 0;
  const lines = step.paths.map((p) => {
    try {
      return describeFile(root, p, deadline);
    } catch (e) {
      failures++;
      const message = (e as Error).message;
      return message.startsWith('"') ? message : `"${clip(p, 120)}": ${message}`;
    }
  });
  return { title: `stat_summary ${step.paths.length} path${step.paths.length > 1 ? 's' : ''}${failures ? `, ${failures} unavailable` : ''}`, body: lines.join('\n'), failed: failures > 0 };
}

/** Supports **, *, ?, [abc] and {a,b}. The result only ever runs through matchLines. */
export function globToRegex(glob: string): string {
  let out = '';
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      const dir = glob[i + 2] === '/';
      out += dir ? '(?:[^/]+/)*' : '.*';
      i += dir ? 2 : 1;
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '[' && glob.indexOf(']', i + 2) > 0) {
      const end = glob.indexOf(']', i + 2);
      const set = glob.slice(i + 1, end).replace(/[\\\]\[]/g, '\\$&');
      out += `(?!/)[${set.startsWith('!') ? `^${set.slice(1)}` : set}]`;
      i = end;
    } else if (c === '{' && glob.indexOf('}', i) > 0) {
      out += '(?:';
      braces++;
    } else if (c === '}' && braces > 0) {
      out += ')';
      braces--;
    } else if (c === ',' && braces > 0) out += '|';
    else out += c.replace(/[.+^$()|{}\\[\]]/g, '\\$&');
  }
  return `^${out}$`;
}

export function globCount(root: string, step: Extract<Step, { type: 'glob_count' }>, deadline = Infinity): StepOutput {
  // No Windows file name contains a backslash, so there it can only be a separator.
  const pattern = WINDOWS ? step.pattern.replaceAll('\\', '/') : step.pattern;
  if (isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..')) throw new Error('the pattern must be relative and must not contain "..": use "path" for the folder');
  const base = confine(root, step.path ?? '.');
  const skip = new Set(['.git', 'node_modules', '.foldlens'].filter((d) => !pattern.includes(d)));
  const files: string[] = [];
  const queue = [base];
  let seen = 0;
  let unread = 0;
  while (queue.length && seen < WALK_MAX_ENTRIES) {
    checkTime(deadline);
    const dir = queue.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      // A count of zero must mean "nothing there", never "could not look".
      if (dir === base) throw new Error(`"${clip(step.path ?? '.', 120)}": ${(e as NodeJS.ErrnoException).code === 'ENOTDIR' ? 'not a folder' : 'not accessible'}`);
      unread++;
      continue;
    }
    for (const e of entries) {
      seen++;
      // Links are neither followed nor counted, so the walk cannot leave the root or go in circles.
      if (e.isDirectory() && !skip.has(e.name)) queue.push(join(dir, e.name));
      else if (e.isFile()) files.push(relative(base, join(dir, e.name)).split(sep).join('/'));
    }
  }
  const hits = matchLines(globToRegex(pattern.replace(/^\.\//, '')), 's', files).map((i) => files[i]!).sort();
  const byExt = new Map<string, number>();
  for (const f of hits) {
    const ext = /[^/](\.[^./]+)$/.exec(f)?.[1] ?? '(none)';
    byExt.set(ext, (byExt.get(ext) ?? 0) + 1);
  }
  const kinds = [...byExt].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([e, n]) => `${e} ${n}`).join(', ');
  const more = hits.length > NAMES_SHOWN;
  const gaps = [...(seen >= WALK_MAX_ENTRIES ? [`stopped after ${WALK_MAX_ENTRIES} entries`] : []), ...(unread ? [`${unread} folder${unread > 1 ? 's' : ''} could not be read`] : [])];
  return {
    title: `glob_count ${pattern}${step.path ? ` in ${step.path}` : ''}: ${hits.length} files${gaps.length ? ` (incomplete: ${gaps.join(', ')})` : ''}`,
    body: [...(byExt.size > 1 ? [`by type: ${kinds}`] : []), ...hits.slice(0, NAMES_SHOWN), ...(more ? [`(+${hits.length - NAMES_SHOWN} more)`] : [])].join('\n'),
    failed: false,
    ...(more ? { full: hits.join('\n') } : {}),
  };
}
