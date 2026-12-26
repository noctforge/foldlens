/**
 * Several look-ups and checks in one tool call. Each separate call costs a full turn: the model
 * thinks again and the whole context is read again. Steps run in order, and a step that fails
 * reports its error in place without stopping the others.
 */
import { capture } from '../cli/exec.ts';
import type { Config } from '../core/config.ts';
import { nativeShownBytes } from '../core/native.ts';
import { toLf } from '../core/platform.ts';
import { redact } from '../core/redact.ts';
import { byteLen, commandSignature, errorHash, isErrorLine, sanitizeInline } from '../core/text.ts';
import { foldAndArchive, type FoldResult } from '../folders/index.ts';
import { clip } from '../folders/shared.ts';
import { describeAttempts, knownDeadEnd, markFixed } from '../ledger/index.ts';
import type { Store } from '../store/store.ts';
import { checkTime, confine, globCount, readSlice, statSummary, type StepOutput } from './files.ts';
import { DEFAULT_OUTPUT_BYTES, parseStep, type BatchSpec, type Step } from './spec.ts';

export { parseSpec, EXAMPLE, MAX_SPEC_BYTES } from './spec.ts';

const STEP_TIMEOUT_S = 60;
/** Claude Code stops a Bash call after 120 seconds unless told otherwise; answer before that. */
const BATCH_TIMEOUT_S = 110;
/** An exit code of 1 from these means "no match" or "differs", which is an answer and not a failure. */
const ANSWERS_WITH_ONE = /^(?:e?grep|fgrep|rg|diff|cmp|test|git (?:grep|diff))\b/;

interface Outcome extends StepOutput {
  /** Head only for file content, which must stay contiguous; output may lose its middle. */
  kind: 'file' | 'output';
  signature: string;
  hash?: string;
  /** Archive that already holds the full text. */
  id?: string;
}

export interface BatchResult {
  text: string;
  steps: number;
  failed: number;
}

export interface BatchOptions {
  /** Real path. Files outside it cannot be read, and no step can start outside it. */
  root: string;
  cfg: Config;
  store: Store;
  recall: (id: string) => string;
}

const oneLine = (s: string, max = 160): string => clip(redact(s).replace(/[\x00-\x20\x7f-\x9f\u2028-\u202e\u2066-\u2069]+/g, ' ').trim(), max);

async function runExec(step: Extract<Step, { type: 'exec' }>, remainingMs: number, o: BatchOptions): Promise<Outcome> {
  const [cmd, ...args] = step.argv as [string, ...string[]];
  const cwd = step.cwd === undefined ? o.root : confine(o.root, step.cwd);
  const started = Date.now();
  const { code, output, note } = await capture({ cmd, args, cwd, timeoutMs: Math.min((step.timeout_s ?? STEP_TIMEOUT_S) * 1000, remainingMs), maxBytes: o.cfg.maxInputBytes });
  const seconds = Math.round((Date.now() - started) / 1000);
  const command = redact(step.argv.join(' '));
  const signature = commandSignature(command);
  const failed = code !== 0 && !(code === 1 && ANSWERS_WITH_ONE.test(signature));
  let fold: FoldResult | null = null;
  try {
    fold = foldAndArchive({ text: output, signature, command, nativeBytes: nativeShownBytes(byteLen(output), failed ? 'bash-failed' : 'bash'), recall: () => 'see the last line' }, o.cfg, o.store);
    if (!failed) markFixed(o.store, signature);
  } catch (e) {
    // The program did run, so its output must be reported even if the store is unusable.
    o.store.logError('batch', e);
  }
  const text = fold?.text ?? toLf(redact(output));
  const lines = [note, text.trimEnd()].filter(Boolean);
  const hash = failed ? errorHash(redact(`${note}\n${output}`), signature) : undefined;
  if (hash) {
    const dead = knownDeadEnd(o.store, signature, hash);
    if (dead) lines.unshift(`known dead end ${describeAttempts(dead)}`);
  }
  return {
    kind: 'output',
    title: `exec ${oneLine(command)}: exit ${code}${seconds > 0 ? `, ${seconds}s` : ''}`,
    body: lines.join('\n'),
    failed,
    signature,
    ...(hash ? { hash } : {}),
    ...(fold ? { id: fold.id } : {}),
  };
}

async function runStep(raw: unknown, deadline: number, o: BatchOptions): Promise<Outcome> {
  let what = typeof raw === 'object' && raw !== null && typeof (raw as { type?: unknown }).type === 'string' ? oneLine((raw as { type: string }).type, 30) : 'step';
  try {
    const step = parseStep(raw);
    if (step.type === 'exec') {
      what = `exec ${oneLine(step.argv.join(' '))}`;
      checkTime(deadline);
      return await runExec(step, deadline - Date.now(), o);
    }
    what = `${step.type} ${oneLine(step.type === 'read_slice' ? step.path : step.type === 'glob_count' ? `${step.pattern}${step.path ? ` in ${step.path}` : ''}` : step.paths.join(' '))}`;
    checkTime(deadline);
    const out = step.type === 'read_slice' ? readSlice(o.root, step, o.cfg.maxInputBytes) : step.type === 'glob_count' ? globCount(o.root, step, deadline) : statSummary(o.root, step, deadline);
    const body = redact(out.body);
    // The hook only sees which step failed, so a step that works is reported to the ledger from here.
    try {
      if (!out.failed) markFixed(o.store, what);
    } catch (e) {
      o.store.logError('batch', e);
    }
    return { kind: 'file', ...out, title: oneLine(out.title, 240), body, signature: what, ...(out.failed ? { hash: errorHash(body, what) } : {}) };
  } catch (e) {
    const message = oneLine(e instanceof Error ? e.message : String(e), 400);
    return { kind: 'file', title: `${what}: ERROR`, body: message, failed: true, signature: what, hash: errorHash(message, what) };
  }
}

/** Largest equal share such that small bodies keep their size and only large ones are cut. */
export function fairShare(sizes: number[], total: number): number {
  let left = total;
  let open = sizes.length;
  for (const s of sizes.toSorted((a, b) => a - b)) {
    if (s > left / open) return Math.floor(left / open);
    left -= s;
    open--;
  }
  return Number.MAX_SAFE_INTEGER;
}

/** Whole lines while they fit; a single line that is too long by itself is cut. */
function take(lines: string[], max: number): string[] {
  const out: string[] = [];
  let bytes = 0;
  for (const l of lines) {
    bytes += byteLen(l) + 1;
    if (bytes > max) {
      if (out.length === 0) out.push(Buffer.from(l, 'utf8').subarray(0, Math.max(0, max - 8)).toString('utf8').replace(/\uFFFD+$/, '') + '…');
      break;
    }
    out.push(l);
  }
  return out;
}

export function shorten(body: string, max: number, kind: 'file' | 'output', ref: string): string {
  const lines = body.split('\n');
  const room = Math.max(80, max - 60);
  if (kind === 'file') {
    const head = take(lines, room);
    return [...head, `⋯ ${lines.length - head.length} more lines, all in ${ref}`].join('\n');
  }
  const head = take(lines, room * 0.35);
  const tail = take(lines.slice(head.length).reverse(), room * 0.35).reverse();
  const middle = lines.slice(head.length, lines.length - tail.length);
  const errors = take([...new Set(middle.filter(isErrorLine))].map((l) => clip(l, 300)), room * 0.3);
  return [...head, `⋯ ${middle.length} lines, all in ${ref}${errors.length ? '; error-like ones:' : ''}`, ...errors, ...(errors.length ? ['⋯'] : []), ...tail].join('\n');
}

export async function runBatch(spec: BatchSpec, o: BatchOptions): Promise<BatchResult> {
  const asked = spec.steps.reduce<number>((a, s) => a + (typeof (s as { timeout_s?: unknown } | null)?.timeout_s === 'number' ? (s as { timeout_s: number }).timeout_s : 0), 0);
  const deadline = Date.now() + (spec.timeout_s ?? Math.max(BATCH_TIMEOUT_S, Math.min(asked, 86_400))) * 1000;
  const done: Outcome[] = [];
  for (const raw of spec.steps) done.push(await runStep(raw, deadline, o));

  const failures = done.filter((d) => d.failed);
  // A program that failed says more than a path that was not found.
  const program = done.findIndex((d) => d.failed && d.kind === 'output');
  const at = program >= 0 ? program : done.findIndex((d) => d.failed);
  // The hook reads this line back (see parseBatchHeader), so it never contains program output.
  const header = `[FoldLens batch] ${done.length} steps, ${failures.length} failed${at >= 0 ? ` | see #${at + 1} err ${done[at]!.hash} ${sanitizeInline(done[at]!.signature, 140)}` : ''}`;
  const footer = (id: string): string => `Full text of an fl_ id: ${o.recall(id)}`;
  const limit = spec.max_bytes ?? DEFAULT_OUTPUT_BYTES;
  const fixed = byteLen(header) + byteLen(footer('fl_000000000000')) + 2 + done.reduce((a, d, i) => a + byteLen(`#${i + 1} ${d.title}\n\n`), 0);
  const share = Math.max(120, fairShare(done.map((d) => byteLen(d.body)), limit - fixed));

  let lastId = '';
  const parts = done.map((d, i) => {
    let body = d.body;
    const cut = byteLen(body) > share;
    if (cut || d.full !== undefined) {
      try {
        const id = d.id ?? o.store.putArchive(d.full ?? d.body, { folder: 'batch', s: d.signature });
        lastId = id;
        body = cut ? shorten(body, share, d.kind, id) : `${body}\n(long lines or names cut; all in ${id})`;
      } catch (e) {
        // No safe copy, no cut: the whole text goes out and Claude Code's own limit applies.
        o.store.logError('batch', e);
        body = d.full ?? d.body;
      }
    } else if (d.id) lastId = d.id;
    return `#${i + 1} ${d.title}${body === '' ? '' : `\n${body}`}`;
  });
  let text = [header, ...parts, ...(lastId ? [footer(lastId)] : [])].join('\n');
  if (byteLen(text) > limit) {
    // Many steps under a tiny limit: the titles alone can exceed it.
    try {
      const id = o.store.putArchive(text, { folder: 'batch', s: 'batch' });
      text = `${shorten(text, limit - byteLen(footer(id)) - 1, 'file', id)}\n${footer(id)}`;
    } catch (e) {
      o.store.logError('batch', e);
    }
  }
  return { text, steps: done.length, failed: failures.length };
}

/** For the hook: which step failed, from the line that FoldLens itself wrote. */
export function parseBatchHeader(text: string): { failed: boolean; signature?: string; hash?: string } | null {
  const m = /^\[FoldLens batch\] \d+ steps, (\d+) failed(?: \| see #\d+ err ([a-f0-9]{12}) ([^\r\n]{1,160}))?(?:\r?\n|$)/.exec(text);
  if (!m) return null;
  return { failed: m[1] !== '0', ...(m[2] ? { hash: m[2], signature: m[3]! } : {}) };
}
