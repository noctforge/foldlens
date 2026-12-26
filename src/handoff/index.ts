/**
 * STATE.md: what a fresh window needs to continue, in at most 2KB. Unlike the checkpoint, which one
 * session gets back after its own compaction, this is a file that another session can read.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { latestTodos, readTranscriptEnds } from '../checkpoint/index.ts';
import { replaceFile } from '../core/platform.ts';
import { redact } from '../core/redact.ts';
import { byteLen, sanitizeInline, SHELL_TOOL } from '../core/text.ts';
import { humanText, type TranscriptLine } from '../core/transcript.ts';
import { describeAttempts, openDeadEnds } from '../ledger/index.ts';
import { ignoreSelf, type DeadEnd, type SessionEvent, type Store, type ToolEvent } from '../store/store.ts';

export const STATE_FILE = '.foldlens/STATE.md';
export const STATE_MAX_BYTES = 2048;
const MAX_VERIFIED = 8;

/** Said explicitly with the command's flags. Kept in the store, so a refresh does not lose it. */
export interface Stated {
  goal?: string;
  next?: string;
  verified: string[];
}

export interface HandoffInput {
  goal?: string | undefined;
  next?: string | undefined;
  verified?: string[] | undefined;
  /** Forget what was stated for an earlier task. */
  fresh?: boolean;
}

function savedState(store: Store): Stated {
  const o = store.readHandoff();
  if (typeof o !== 'object' || o === null) return { verified: [] };
  const { goal, next, verified } = o as Record<string, unknown>;
  return {
    ...(typeof goal === 'string' ? { goal } : {}),
    ...(typeof next === 'string' ? { next } : {}),
    verified: Array.isArray(verified) ? verified.filter((v): v is string => typeof v === 'string') : [],
  };
}

const CHECK = /\b(?:test|tests|pytest|jest|vitest|build|lint|check|typecheck|tsc|verify|verifier|probe|validate)\b/i;

/** Check-like commands whose latest run passed, with the number of edits made since. */
function passingChecks(tools: ToolEvent[]): string[] {
  const latest = new Map<string, { ok: boolean; at: number }>();
  tools.forEach((e, at) => {
    if ((!SHELL_TOOL.test(e.n) && !e.n.includes('fl_exec')) || !CHECK.test(e.s)) return;
    latest.delete(e.s);
    latest.set(e.s, { ok: e.ok, at });
  });
  return [...latest]
    .filter(([, r]) => r.ok)
    .reverse()
    .map(([s, r]) => {
      const edits = tools.slice(r.at + 1).filter((e) => e.eh && e.ok).length;
      return `\`${sanitizeInline(s, 80)}\` passed${edits ? `, but ${edits} edit${edits > 1 ? 's' : ''} since: run it again` : ''}`;
    });
}

export function buildState(opts: { stated: Stated; lines: TranscriptLine[]; events: SessionEvent[]; deadEnds: DeadEnd[]; recall: string; now?: Date }): string {
  const { stated, lines, events, deadEnds } = opts;
  const tools = events.filter((e): e is ToolEvent => e.e === 'tool');
  const human = lines.map(humanText).filter((t): t is string => t !== null);
  const clean = (s: string, max: number): string => sanitizeInline(redact(s), max);

  const goal = stated.goal ?? human[0];
  const todo = latestTodos(lines);
  const next = stated.next ? [stated.next] : todo.slice(0, 3);
  const edits = new Map<string, number>();
  for (const e of tools) {
    if (!e.eh || !e.ok || !e.f) continue;
    const n = (edits.get(e.f) ?? 0) + 1;
    edits.delete(e.f);
    edits.set(e.f, n);
  }
  const folds = [...new Map(tools.filter((e) => e.id).map((e) => [e.id!, e])).values()].reverse();

  const sections: { title: string; items: string[] }[] = [
    { title: 'Goal', items: goal ? [clean(goal, 260)] : [] },
    { title: 'Verified Working', items: [...stated.verified.toReversed().map((v) => clean(v, 140)), ...passingChecks(tools)] },
    { title: 'Dead Ends / Do Not Retry', items: deadEnds.map((d) => `\`${clean(d.signature, 80)}\` ${describeAttempts(d)}`) },
    { title: 'Active Files', items: [...edits].reverse().map(([f, n]) => `${clean(f, 110)}${n > 1 ? ` ×${n}` : ''}`) },
    { title: 'Next Step', items: next.map((t) => clean(t, 200)) },
    { title: `Archive Pointers (${opts.recall})`, items: folds.map((e) => `${e.id} ${e.fd}: ${clean(e.s, 60)}`) },
  ];
  const head = `# FoldLens STATE, ${(opts.now ?? new Date()).toISOString().slice(0, 16).replace('T', ' ')} UTC\n`;
  const chosen = sections.map(() => [] as string[]);
  let bytes = byteLen(head) + sections.reduce((a, s) => a + byteLen(`\n## ${s.title}\n- not recorded\n`), 0);
  // One item per section and round, so that a long list cannot push the next step out.
  for (let round = 0, added = true; added && round < 12; round++) {
    added = false;
    sections.forEach((s, i) => {
      const item = s.items[round];
      if (item === undefined || item === '' || chosen[i]!.length < round) return;
      const cost = byteLen(`- ${item}\n`);
      if (bytes + cost > STATE_MAX_BYTES) return;
      bytes += cost;
      chosen[i]!.push(item);
      added = true;
    });
  }
  return `${head}${sections.map((s, i) => `\n## ${s.title}\n${(chosen[i]!.length ? chosen[i]! : ['not recorded']).map((x) => `- ${x}\n`).join('')}`).join('')}`;
}

function writeState(projectDir: string, text: string): string {
  const dir = join(projectDir, '.foldlens');
  const file = join(projectDir, STATE_FILE);
  for (const p of [dir, file, join(dir, '.gitignore')]) if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`refusing to write through symlink ${p}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The folder ignores itself, so a local store outside the repo does not leave this one unignored.
  ignoreSelf(dir);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  replaceFile(tmp, file);
  return file;
}

export const hasState = (projectDir: string): boolean => existsSync(join(projectDir, STATE_FILE));
export const readState = (projectDir: string): string => readFileSync(join(projectDir, STATE_FILE), 'utf8');

/** Merges new statements into the saved ones, then rebuilds the file from store and transcript. */
export function handoff(projectDir: string, store: Store, input: HandoffInput, opts: { transcriptPath?: string | undefined; sessionId?: string | undefined; recall: string }): { file: string; text: string } {
  const saved = input.fresh ? { verified: [] } : savedState(store);
  const clean = (s: string): string => sanitizeInline(redact(s), 300);
  const added = (input.verified ?? []).map(clean).filter(Boolean);
  const stated: Stated = {
    ...saved,
    ...(input.goal ? { goal: clean(input.goal) } : {}),
    ...(input.next ? { next: clean(input.next) } : {}),
    verified: [...saved.verified.filter((v) => !added.includes(v)), ...added].slice(-MAX_VERIFIED),
  };
  if (input.fresh || input.goal || input.next || added.length) store.writeHandoff(stated);
  const session = opts.sessionId ?? store.sessions()[0]?.id;
  const text = buildState({
    stated,
    lines: opts.transcriptPath ? readTranscriptEnds(opts.transcriptPath) : [],
    events: session ? store.events(session, 1 << 20) : [],
    deadEnds: openDeadEnds(store),
    recall: opts.recall,
  });
  return { file: writeState(projectDir, text), text };
}
