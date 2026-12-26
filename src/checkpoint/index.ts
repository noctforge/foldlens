import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { byteLen, isErrorLine, sanitizeInline, SHELL_TOOL, truncate } from '../core/text.ts';
import { redact } from '../core/redact.ts';
import { blocksOf, humanText, type TranscriptLine } from '../core/transcript.ts';
import { parseJsonl, type SessionEvent, type Store, type ToolEvent } from '../store/store.ts';

export const CHECKPOINT_MAX_BYTES = 2000;

const CONSTRAINT =
  /\b(?:must|never|always|don'?t|do not|only|without|strictly|required?|avoid|make sure|keep)\b|(?:^|[\s,.;:(])(?:нельзя|никогда|всегда|обязательно|только|не надо|не трогай|не меняй|не удаляй|строго|без|важно|должн[ыоа]?)(?=$|[\s,.;:)])/iu;

/** First 1MB (the task) plus last 8MB (current state): bounded even for a 100MB overnight file. */
export function readTranscriptEnds(path: string): TranscriptLine[] {
  const HEAD = 1 << 20;
  const TAIL = 8 << 20;
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return [];
  }
  try {
    const { size } = fstatSync(fd);
    const read = (start: number, len: number): string => {
      const buf = Buffer.alloc(len);
      return buf.toString('utf8', 0, readSync(fd, buf, 0, len, start));
    };
    if (size <= HEAD + TAIL) return parseJsonl<TranscriptLine>(read(0, size));
    return [...parseJsonl<TranscriptLine>(read(0, HEAD)), ...parseJsonl<TranscriptLine>(read(size - TAIL, TAIL))];
  } finally {
    closeSync(fd);
  }
}

function extractConstraints(messages: string[]): string[] {
  const found: string[] = [];
  for (const m of messages) {
    for (const piece of m.split(/\n+|(?<=[.!?])\s+/)) {
      const s = sanitizeInline(piece.replace(/^[\s>*#\d.)-]+/, '').replace(/\*\*/g, ''), 170);
      if (s.length >= 8 && CONSTRAINT.test(s) && !found.includes(s)) found.push(s);
    }
  }
  // The opening brief sets the rules, the latest messages amend them.
  return found.length <= 9 ? found : [...found.slice(0, 5), ...found.slice(-4)];
}

export function latestTodos(lines: TranscriptLine[]): string[] {
  for (const l of lines.toReversed()) {
    for (const b of blocksOf(l)) {
      if (b.type !== 'tool_use' || b.name !== 'TodoWrite' || !Array.isArray(b.input?.['todos'])) continue;
      return (b.input['todos'] as { content?: unknown; status?: unknown }[])
        .filter((t) => t.status !== 'completed')
        .map((t) => `[${t.status === 'in_progress' ? '~' : ' '}] ${sanitizeInline(String(t.content ?? ''), 90)}`);
    }
  }
  return [];
}

export function buildCheckpoint(opts: { lines: TranscriptLine[]; events: SessionEvent[]; notes?: string[]; recall: string }): string {
  const { lines, events, notes = [] } = opts;
  const tools = events.filter((e): e is ToolEvent => e.e === 'tool');
  const human = lines.map(humanText).filter((t): t is string => t !== null).map(redact);
  const goal = human[0] ? sanitizeInline(human[0], 260) : '';
  const latest = human.length > 1 ? sanitizeInline(human.at(-1)!, 200) : '';

  const lastSaid = lines.findLast((l) => l.type === 'assistant' && !l.isSidechain && blocksOf(l).some((b) => b.type === 'text' && (b.text ?? '').trim().length > 20));
  const progress = lastSaid ? sanitizeInline(redact(blocksOf(lastSaid).filter((b) => b.type === 'text').map((b) => b.text ?? '').join(' ')), 260) : '';

  const edits = new Map<string, number>();
  for (const e of tools) if (e.eh && e.ok && e.f) edits.set(e.f, (edits.get(e.f) ?? 0) + 1);
  if (edits.size === 0) {
    for (const l of lines) for (const b of blocksOf(l)) if (b.type === 'tool_use' && /^(?:Edit|Write|MultiEdit)$/.test(b.name ?? '') && typeof b.input?.['file_path'] === 'string') edits.set(b.input['file_path'], (edits.get(b.input['file_path']) ?? 0) + 1);
  }

  // Failures that a later run of the same command did not resolve.
  const failures = new Map<string, { count: number; ec?: string | undefined }>();
  for (const e of tools) {
    if (e.ok) failures.delete(e.s);
    else if (SHELL_TOOL.test(e.n) || e.n.includes('fl_exec')) failures.set(e.s, { count: (failures.get(e.s)?.count ?? 0) + 1, ec: e.ec ?? failures.get(e.s)?.ec });
  }
  const pointers = [...new Map(tools.filter((e) => e.id).map((e) => [e.id!, e])).values()].slice(-6).reverse();

  // Highest value first. Items are added while they fit, so the size cap can only cost the tail.
  const sections: [title: string, items: string[]][] = [
    ['User constraints (verbatim excerpts)', extractConstraints(human).map((c) => `- ${c}`)],
    ['Goal', goal ? [`- ${goal}`, ...(latest && latest !== goal ? [`- Latest request: ${latest}`] : [])] : []],
    ['Notes saved during the session', notes.slice(-5).map((n) => `- ${sanitizeInline(redact(n), 220)}`)],
    ['Commands still failing; do not repeat unchanged', [...failures].sort((a, b) => b[1].count - a[1].count).slice(0, 6).map(([s, f]) => `- \`${sanitizeInline(s, 90)}\` failed ×${f.count}${f.ec ? ` (${sanitizeInline(f.ec, 40)})` : ''}`)],
    ['Progress', [...(progress ? [`- ${progress}`] : []), ...latestTodos(lines).slice(0, 6).map((t) => `- ${t}`)]],
    ['Edited files', [...edits].slice(-14).reverse().map(([f, n]) => `- ${sanitizeInline(f, 110)}${n > 1 ? ` ×${n}` : ''}`)],
    [`Archived outputs (${opts.recall})`, pointers.map((e) => `- ${e.id} ${e.fd}: ${sanitizeInline(e.s, 70)}`)],
  ];
  let out = '# FoldLens checkpoint (state before compaction)';
  for (const [title, items] of sections) {
    let head = `\n## ${title}`;
    for (const item of items) {
      if (byteLen(out) + byteLen(head) + byteLen(item) + 1 > CHECKPOINT_MAX_BYTES) break;
      out += `${head}\n${item}`;
      head = '';
    }
  }
  return `${out}\n`;
}

const ERROR_CLASS = /\b(?:[A-Z][A-Za-z]{2,40}(?:Error|Exception)|TS\d{4,5}|E\d{4}|ERR_[A-Z_]{3,40}|ENOENT|EACCES|ECONNREFUSED|ETIMEDOUT|EADDRINUSE|SIGSEGV|SIGKILL)\b/;
/** A machine-shaped token only, so no free text from tool output can reach a system reminder. */
export function errorClass(text: string): string | undefined {
  const line = text.split('\n').find((l) => isErrorLine(l) && ERROR_CLASS.test(l));
  const m = ERROR_CLASS.exec(line ?? '');
  return m ? truncate(m[0], 40) : undefined;
}

export const checkpointFor = (store: Store, sessionId: string, transcriptPath: string | undefined, recall: string): string => {
  const lines = transcriptPath ? readTranscriptEnds(transcriptPath) : [];
  const events = store.events(sessionId, 1 << 20);
  const start = events[0]?.t ?? Date.now() - 86_400_000;
  return buildCheckpoint({ lines, events, notes: store.notesSince(start), recall });
};
