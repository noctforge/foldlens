/**
 * A result that repeats, wholly or mostly, what is still in context: only the changes are sent.
 * The comparison is made between what Claude saw then and what it would see now, so nothing is
 * missing from the context that would have been there otherwise. The one exception is stated in the
 * text: lines that differ only in a duration or a clock time are counted, not listed.
 */
import { byteLen, fmtBytes, isErrorLine, truncate } from '../core/text.ts';
import type { GuardEvent, SessionEvent, ToolEvent } from '../store/store.ts';
import { FOLD_MARK } from './index.ts';
import { clip } from './shared.ts';

/** Changed lines beyond this are not a repeat any more, and finding them would take too long. */
const MAX_EDITS = 200;
/** A changed line is shown whole or the result is not shortened at all. */
const MAX_CHANGED_LINE = 1000;
const MAX_RATIO = 0.5;
const MIN_SAVED_BYTES = 512;
/** Up to this many lines that differ only in times are still shown; the last ones, where totals are. */
const TIMES_SHOWN = 3;
export const MAX_VIEW_BYTES = 64 * 1024;
/** Folded outputs are compared in full up to this size. */
export const MAX_DIFF_BYTES = 512 * 1024;
/** Claude Code may clear old results when a session was idle for about as long as the cache lives. */
const MAX_IDLE_MS = 50 * 60_000;

const TIMES =
  /\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(?:Z|[+-]\d\d:?\d\d)?|(?<!\d:)(?<![\w.-])\d{1,2}:\d\d:\d\d(?:[.,]\d+)?(?![\w:])|(?<!\d:)(?<![\w.-])\d{1,3}:\d\d\.\d+(?![\w:])|(?<![\w.-])\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|minutes?)\b/g;
const withoutTimes = (line: string): string => line.trimEnd().replace(TIMES, '<t>');

export interface View {
  /** The whole output, or the fold of it, without the FoldLens header lines, whose ids differ between runs. */
  text: string;
  /** Archive that holds, or will hold, the full output behind it. */
  id: string;
  folded: boolean;
  /** Bytes Claude would be shown: with the header lines, or inside a JSON wrapper. */
  size: number;
}

/**
 * One item per line for JSON without line breaks, so that a change in it can be named. Only space is
 * added between tokens: numbers and strings stay as they were written.
 */
export function splitJson(text: string): string {
  if (!/[^\n]{400}/.test(text)) return text;
  return text
    .split('\n')
    .map((l) => {
      const at = l.length < 400 ? -1 : l.slice(0, 200).search(/[[{]/);
      return at < 0 ? l : `${l.slice(0, at)}${splitLine(l.slice(at))}`;
    })
    .join('\n');
}

function splitLine(t: string): string {
  let out = '';
  let depth = 0;
  let from = 0;
  const cut = (at: number, level: number): void => {
    out += `${t.slice(from, at)}\n${' '.repeat(Math.min(level, 40))}`;
    from = at;
    while (t[from] === ' ') from++;
  };
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (c === '"') {
      for (i++; i < t.length && t[i] !== '"'; i++) if (t[i] === '\\') i++;
    } else if (c === '{' || c === '[') cut(i + 1, ++depth);
    else if (c === '}' || c === ']') cut(i, --depth < 0 ? (depth = 0) : depth);
    else if (c === ',') cut(i + 1, depth);
  }
  return out + t.slice(from);
}

export const withoutHeaders = (text: string): string => text.split('\n').filter((l) => !l.startsWith(FOLD_MARK)).join('\n');

export interface Base {
  event: ToolEvent;
  /** Tool calls ago, in the same context. */
  back: number;
}

/**
 * Earlier results that are still in context: the same output, from any command, and the last one of
 * this command that was shown in full or as a fold. Changes are never listed against a list of changes.
 */
export function findBase(events: SessionEvent[], now: { signature: string; id: string; agent?: string | undefined; t: number }, window: number): { same?: Base; last?: Base } {
  let back = 0;
  let later = now.t;
  let same: Base | undefined;
  let last: Base | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.e === 'compact' || later - e.t > MAX_IDLE_MS) break;
    later = e.t;
    // A subagent has a context of its own.
    if (e.e !== 'tool' || e.ag !== now.agent) continue;
    if (++back > window) break;
    if (e.src === undefined) continue;
    if (e.src === now.id && e.v) return { same: { event: e, back } };
    // Shown as changes only: good enough if what they were changes to is still in context as well.
    if (e.src === now.id) same ??= { event: e, back };
    if (!e.v) continue;
    if (same && e.s === same.event.s) return { same };
    if (e.s === now.signature) last ??= { event: e, back };
  }
  return last ? { last } : {};
}

/** Recent views with their entire dependency chain still inside the context boundary. */
export function recentBases(events: SessionEvent[], now: { agent?: string | undefined; t: number }, window: number, visible: (e: ToolEvent) => boolean, allowDeltas: boolean): Base[] {
  const recent: Base[] = [];
  let later = now.t;
  let back = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.e === 'compact' || later - e.t > MAX_IDLE_MS) break;
    later = e.t;
    if (e.e !== 'tool' || e.ag !== now.agent) continue;
    if (++back > window) break;
    if (e.v || e.rv) recent.push({ event: e, back });
  }
  const byId = new Map(recent.filter((b) => b.event.rid).map((b) => [b.event.rid!, b]));
  const valid = (b: Base, remaining: number): boolean => {
    if (!visible(b.event)) return false;
    if (b.event.v) return true;
    const parent = b.event.parent && byId.get(b.event.parent);
    return !!parent && parent.back > b.back && remaining > 0 && valid(parent, remaining - 1);
  };
  return recent.filter((b) => (b.event.v || allowDeltas) && valid(b, 7));
}

/** Asking for full text grants exactly one unshortened result, and three recalls stop shortening. */
export function repeatPolicy(events: GuardEvent[], key: string): "allow" | "grace" | "off" {
  let pending: string | undefined;
  let asked = 0;
  let grace = false;
  for (const e of events.filter((x) => x.s === key).slice(-40)) {
    if (e.e === 'fold') { pending = e.id; grace = false; }
    else if (e.e === 'pass') grace = false;
    else if (e.e === 'expand' && e.id === pending) {
      asked++;
      pending = undefined;
      grace = true;
      if (asked >= 3) return "off";
    }
  }
  return grace ? "grace" : "allow";
}

/** Remove only insignificant indentation from a validated JSON payload; retain line order,
 * lexical numbers, quoted strings, and every value. */
export function compactJsonIndent(text: string): string {
  const at = text.search(/[\[{]/);
  if (at < 0 || at > 160) return text;
  const body = text.slice(at);
  try {
    const value: unknown = JSON.parse(body);
    if (value === null || typeof value !== 'object') return text;
  } catch { return text; }
  const compact = body.replace(/^[ \t]+/gm, '');
  return text.slice(0, at) + compact;
}

type Edit = [oldAt: number, newAt: number, op: '=' | '-' | '+'];

/** Shortest edit script (Myers), or null when it is longer than `max`. */
export function diffLines(a: string[], b: string[], max = MAX_EDITS): Edit[] | null {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  const limit = Math.min(max, n + m);
  if (Math.abs(n - m) > limit) return null;
  const v = new Int32Array(2 * limit + 3);
  const mid = limit + 1;
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= limit && found < 0; d++) {
    trace.push(v.slice(mid - d - 1, mid + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[mid + k - 1]! < v[mid + k + 1]!) ? v[mid + k + 1]! : v[mid + k - 1]! + 1;
      while (x < n && x - k < m && a[head + x] === b[head + x - k]) x++;
      v[mid + k] = x;
      if (x >= n && x - k >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return null;

  const middle: Edit[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const row = trace[d]!;
    const at = (k: number): number => row[k + d + 1]!;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    // The edit comes first and then the run of equal lines, so going back the run is undone first.
    const start = down ? at(k + 1) : at(k - 1) + 1;
    while (x > start) middle.push([head + --x, head + --y, '=']);
    if (down) middle.push([head + x, head + --y, '+']);
    else middle.push([head + --x, head + y, '-']);
  }
  while (x > 0 && y > 0) middle.push([head + --x, head + --y, '=']);
  const out: Edit[] = [];
  for (let i = 0; i < head; i++) out.push([i, i, '=']);
  out.push(...middle.reverse());
  for (let i = tail; i > 0; i--) out.push([a.length - i, b.length - i, '=']);
  return out;
}

const indent = (l: string): number => /^\s*/.exec(l)![0].length;

/** Which object a changed line belongs to, in pretty-printed JSON and other indented text. */
function enclosing(lines: string[], at: number): string {
  const names: string[] = [];
  let depth = indent(lines[at] ?? '');
  for (let i = at - 1; i >= 0 && at - i < 400 && depth > 0 && names.length < 3; i--) {
    const l = lines[i]!;
    if (l.trim() === '' || indent(l) >= depth) continue;
    depth = indent(l);
    // A bare bracket says nothing; the first field after it is usually the name or the id.
    const label = /^[\s[{(]+$/.test(l) && i + 1 < at ? lines[i + 1]! : l;
    if (/[\w"]/.test(label)) names.unshift(truncate(label.trim().replace(/[\s,[{(]+$/, ''), 60));
  }
  return names.length ? ` in ${names.join(' > ')}` : '';
}

/** Problems that did not go away must stay visible, or a short answer would read like a clean one. */
function stillThere(lines: string[], withLast: boolean): string[] {
  const errors = lines.filter(isErrorLine);
  // The last line often is the summary; a closing bracket is not.
  const last = withLast ? [lines.findLast((l) => l.trim() !== '') ?? ''].find((l) => /[a-z]{3}/i.test(l)) : undefined;
  return [
    ...(errors.length ? [`unchanged, ${errors.length} error-like line${errors.length > 1 ? 's' : ''}: ${clip(errors[0]!.trim(), 200)}${errors.length > 1 ? ' …' : ''}`] : []),
    ...(last !== undefined && last !== errors[0] ? [`unchanged, last line: ${clip(last.trim(), 200)}`] : []),
  ];
}

/** What both kinds of answer need to know. */
export interface RepeatInput {
  now: View;
  base: Base;
  recall: string;
  compact?: boolean;
  /** Structured results can contain meaningful durations and animation timestamps. */
  preserveTimes?: boolean;
}

const place = (b: Base, what: string): string => `the ${what} of \`${truncate(b.event.s, 90).replaceAll('`', "'")}\` above, ${b.back} tool call${b.back === 1 ? '' : 's'} back`;
const status = (lines: string[]): string[] => (/^\[exit \d+\]$/.test(lines[0]!) ? [lines[0]!] : []);

/** Pure. The output is byte for byte one that Claude has seen, or was told the changes of. */
export function samePointer(r: RepeatInput): string | null {
  const { size } = r.now;
  const lines = r.now.text.split('\n');
  const text = r.compact
    ? [`${FOLD_MARK}${r.now.id}] repeat: identical to ${r.base.event.v ? 'output' : 'result'} ${r.base.back} calls back. Read: ${r.recall}`, ...status(lines), ...stillThere(lines, false)].join('\n')
    : [`${FOLD_MARK}${r.now.id}] repeat: identical to ${place(r.base, r.base.event.v ? 'output' : 'result')} (${fmtBytes(size)}). Full text: ${r.recall}`, ...status(lines), ...stillThere(lines, true)].join('\n');
  return size - byteLen(text) >= (r.compact ? 128 : MIN_SAVED_BYTES) ? text : null;
}

/**
 * Pure. `before` and `after` are the full texts, or the folds where those are too different. Null
 * means that the changes are not worth listing, and the result is shown as usual.
 */
export function listChanges(r: RepeatInput, before: string, after: string, foldsOnly = false): string | null {
  const { size } = r.now;
  const a = before.split('\n');
  const b = after.split('\n');
  const normalise = r.preserveTimes ? (line: string) => line.trimEnd() : withoutTimes;
  const edits = diffLines(a.map(normalise), b.map(normalise));
  if (!edits) return null;
  const hunks: string[] = [];
  const same: string[] = [];
  const times: string[] = [];
  let changed = 0;
  let inHunk = false;
  let oldCount = 0;
  let oldStart = 0;
  let newStart = 0;
  let additions: string[] = [];
  const flush = (): void => {
    if (!inHunk || !r.compact) return;
    hunks.push(`@@ old ${oldStart + 1}, remove ${oldCount}; new ${newStart + 1}`, ...additions);
    oldCount = 0; additions = [];
  };
  for (const [i, j, op] of edits) {
    if (op === '=') {
      flush();
      inHunk = false;
      if (a[i]!.trimEnd() === b[j]!.trimEnd()) same.push(b[j]!);
      else times.push(`+ ${b[j]!.trimEnd()}`);
      continue;
    }
    const line = op === '-' ? a[i]! : b[j]!;
    if (line.length > MAX_CHANGED_LINE) return null;
    if (!inHunk) {
      oldStart = i;
      newStart = j;
      if (!r.compact) hunks.push(`@@ line ${j + 1}${enclosing(op === '-' ? a : b, op === '-' ? i : j)}`);
    }
    inHunk = true;
    changed++;
    if (r.compact) {
      if (op === '-') oldCount++;
      else additions.push(`+ ${line.trimEnd()}`);
    } else hunks.push(`${op} ${line.trimEnd()}`);
  }
  flush();
  if (times.some((l) => l.length > MAX_CHANGED_LINE)) return null;
  const shape = r.base.event.rv ? 'result' : r.base.event.id ? `output (folded, ${r.base.event.id})` : 'output';
  const text = [
    r.compact
      ? `${FOLD_MARK}${r.now.id}] repeat: ${changed === 0 ? 'only times differ' : `${changed} changed lines`}, base ${shape} ${r.base.back} calls back; ${same.length} unchanged.${foldsOnly ? ' Folded views only.' : ''} Read: ${r.recall}`
      : `${FOLD_MARK}${r.now.id}] repeat: ${changed === 0 ? 'only times differ from' : `${changed} changed lines (- old, + new) against`} ${place(r.base, `last ${shape}`)}; the other ${same.length} lines are the same.${foldsOnly ? ' The folds are compared; more may differ in the full texts.' : ''} Full text: ${r.recall}`,
    ...status(b),
    ...hunks,
    ...(times.length ? [`@@ only times differ${times.length > TIMES_SHOWN ? `, last ${TIMES_SHOWN} of ${times.length} lines` : ''}`, ...times.slice(-TIMES_SHOWN)] : []),
    ...stillThere(same, false),
  ].join('\n');
  const bytes = byteLen(text);
  // A list of changes says more than a second fold of the same thing, so there it need not be smaller by much.
  return r.now.folded ? (bytes <= size ? text : null) : bytes <= size * MAX_RATIO && size - bytes >= MIN_SAVED_BYTES ? text : null;
}
