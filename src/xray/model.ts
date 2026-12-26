import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { readTranscriptEnds } from '../checkpoint/index.ts';
import { uniformPath } from '../core/platform.ts';
import { redact } from '../core/redact.ts';
import { byteLen, commandSignature, errorHash, estimateTokens, looksFailed, shortHash } from '../core/text.ts';
import { blocksOf, contextTokens, humanText, num, resultText, type TranscriptLine } from '../core/transcript.ts';
import { parseJsonl, type SessionEvent, type Store } from '../store/store.ts';

export interface Item {
  /** Model request after which this result entered the context (1-based). */
  turn: number;
  ts: number | undefined;
  tool: string;
  signature: string;
  file: string | undefined;
  bytes: number;
  ok: boolean;
  errHash: string | undefined;
  contentHash: string | undefined;
  editKey: string | undefined;
  structured: boolean;
}

/** One context window: the main conversation, or one subagent. */
export interface Context {
  name: string;
  turns: number;
  items: Item[];
  /** Turn numbers after which the context was compacted. */
  compactions: number[];
  /** Tokens in the very first request: system prompt, tool schemas, CLAUDE.md, first message. */
  baseline: number;
  /** Per turn: billed output tokens, and visible bytes that stay in context. */
  output: Output[];
  /** Turn numbers after which a person typed something. */
  prompts: number[];
}

export interface Output {
  turn: number;
  tokens: number;
  visibleBytes: number;
  usage: Record<string, unknown>;
  /** First and last transcript line of this request. */
  start: number | undefined;
  end: number | undefined;
  model: string | undefined;
}

export interface Session {
  source: 'transcript' | 'journal';
  path: string;
  id: string;
  start: number | undefined;
  end: number | undefined;
  contexts: Context[];
  /** Totals reported by the API; null for a FoldLens journal, which cannot see them. */
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number } | null;
  saved: { folds: number; bytes: number; tokenTurns: number; alerts: number } | null;
}

const ASSET = /\.(?:obj|gltf|glb|stl|ply|svg|fbx|usda?|dae|mtl)\b/i;
const GENERATED = /(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|\.min\.(?:js|css)|\.map|\.geojson)\b/i;
const VIEW = /^(?:cat|bat|head|tail|sed|less|nl|python3? -m json\.tool|jq|curl|Get-Content|gc|type)\b/i;

export function isStructured(target: string, bytes: number, text?: string): boolean {
  if (ASSET.test(target) && (bytes > 512 || text === undefined)) return true;
  if (GENERATED.test(target)) return true;
  if (/\.json\b/i.test(target) && bytes > 8192) return true;
  return text !== undefined && bytes > 8192 && /^\s*[[{]/.test(text) && /[\]}]\s*$/.test(text);
}

const newContext = (name: string): Context => ({ name, turns: 0, items: [], compactions: [], baseline: 0, output: [], prompts: [] });

export function parseTranscript(lines: TranscriptLine[], path = ''): Session {
  const contexts = new Map<string, Context>();
  const messages = new Map<string, { ctx: Context; turn: number; usage: Record<string, unknown>; visible: number; start: number | undefined; end: number | undefined; model: string | undefined }>();
  const calls = new Map<string, { name: string; input: Record<string, unknown> }>();
  let start: number | undefined;
  let end: number | undefined;
  let id = '';

  for (const l of lines) {
    const ts = l.timestamp ? Date.parse(l.timestamp) : NaN;
    const time = Number.isNaN(ts) ? undefined : ts;
    if (time !== undefined) {
      start = Math.min(start ?? time, time);
      end = Math.max(end ?? time, time);
    }
    id ||= l.sessionId ?? '';
    const name = l.isSidechain ? `agent ${l.agentId ?? ''}`.trim() : 'main';
    let ctx = contexts.get(name);
    if (!ctx) contexts.set(name, (ctx = newContext(name)));

    if (l.type === 'system' && l.subtype === 'compact_boundary') {
      ctx.compactions.push(ctx.turns);
    } else if (l.type === 'assistant' && l.message) {
      // One API message is written as several lines that repeat the same usage.
      const key = `${name}:${l.message.id ?? `line-${messages.size}`}`;
      let m = messages.get(key);
      if (!m) {
        ctx.turns++;
        m = { ctx, turn: ctx.turns, usage: {}, visible: 0, start: time, end: time, model: l.message.model };
        messages.set(key, m);
      }
      m.end = time ?? m.end;
      if (l.message.usage) m.usage = l.message.usage;
      for (const b of blocksOf(l)) {
        if (b.type === 'text') m.visible += byteLen(b.text ?? '');
        if (b.type !== 'tool_use' || !b.id) continue;
        m.visible += byteLen(JSON.stringify(b.input ?? {}));
        calls.set(b.id, { name: b.name ?? 'unknown', input: b.input ?? {} });
      }
    } else if (l.type === 'user') {
      if (humanText(l) !== null) ctx.prompts.push(ctx.turns);
      for (const b of blocksOf(l)) {
        if (b.type !== 'tool_result') continue;
        const call = calls.get(b.tool_use_id ?? '') ?? { name: 'unknown', input: {} };
        const text = resultText(b.content);
        const command = typeof call.input['command'] === 'string' ? redact(call.input['command']) : undefined;
        const target = [call.input['file_path'], call.input['notebook_path']].find((x): x is string => typeof x === 'string');
        const file = target === undefined ? undefined : uniformPath(target);
        const signature = command !== undefined ? commandSignature(command) : file ? `${call.name} ${file}` : call.name;
        const isEdit = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/.test(call.name);
        const view = command !== undefined && VIEW.test(signature);
        const ok = b.is_error !== true && !(command !== undefined && !view && looksFailed(text));
        const bytes = byteLen(text);
        ctx.items.push({
          turn: ctx.turns,
          ts: time,
          tool: call.name,
          signature,
          file,
          bytes,
          ok,
          errHash: ok ? undefined : errorHash(redact(text), signature),
          contentHash: ok && bytes > 0 ? shortHash(text) : undefined,
          editKey: isEdit ? shortHash(JSON.stringify([call.name, call.input])) : undefined,
          structured: !isEdit && isStructured(file ?? command ?? '', bytes, text),
        });
      }
    }
  }

  const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const m of messages.values()) {
    const u = m.usage;
    usage.input += num(u['input_tokens']);
    usage.cacheRead += num(u['cache_read_input_tokens']);
    usage.cacheWrite += num(u['cache_creation_input_tokens']);
    usage.output += num(u['output_tokens']);
    if (m.turn === 1) m.ctx.baseline = contextTokens(u);
    m.ctx.output.push({ turn: m.turn, tokens: num(u['output_tokens']) || estimateTokens(m.visible), visibleBytes: m.visible, usage: u, start: m.start, end: m.end, model: m.model });
  }
  const used = [...contexts.values()].filter((c) => c.turns > 0 || c.items.length > 0);
  return { source: 'transcript', path, id, start, end, contexts: used, usage, saved: null };
}

/** FoldLens's own journal: no API usage, so one tool call stands in for one turn. */
export function parseJournal(events: SessionEvent[], path = ''): Session {
  const ctx = newContext('main');
  for (const e of events) {
    if (e.e === 'compact') ctx.compactions.push(ctx.turns);
    if (e.e !== 'tool') continue;
    ctx.turns++;
    ctx.items.push({
      turn: ctx.turns,
      ts: e.t,
      tool: e.n,
      signature: e.s,
      file: e.f,
      bytes: e.out,
      ok: e.ok,
      errHash: e.h,
      contentHash: e.c,
      editKey: e.eh,
      structured: !e.eh && (e.fd === 'geometry-asset' || e.fd === 'json' || isStructured(e.f ?? e.s, e.raw)),
    });
  }
  return { source: 'journal', path, id: basename(path, '.jsonl'), start: events[0]?.t, end: events.at(-1)?.t, contexts: [ctx], usage: null, saved: savings(events) };
}

export function savings(events: SessionEvent[]): Session['saved'] {
  let bytes = 0;
  let folds = 0;
  let tokenTurns = 0;
  const tools = events.filter((e) => e.e === 'tool');
  // Walk backwards so that each fold knows how long its result stayed in context.
  let remaining = 0;
  for (const e of events.toReversed()) {
    if (e.e === 'compact') remaining = 0;
    if (e.e !== 'tool') continue;
    if (e.id) {
      folds++;
      bytes += e.nat - e.out;
      tokenTurns += estimateTokens(e.nat - e.out) * remaining;
    }
    remaining++;
  }
  return tools.length === 0 ? null : { folds, bytes, tokenTurns, alerts: events.filter((e) => e.e === 'alert').length };
}

const claudeDir = (): string => process.env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude');

/** Local commands such as `/context` leave a transcript in which the model never answered. */
const hasTurns = (path: string): boolean => readTranscriptEnds(path).some((l) => l.type === 'assistant' && l.message !== undefined && l.message.model !== '<synthetic>');

/** Newest main transcript with at least one turn for this project. Claude Code names the folder after the path. */
export function findTranscript(projectDir: string): string | null {
  const dir = join(claudeDir(), 'projects', resolve(projectDir).replace(/[^A-Za-z0-9]/g, '-'));
  try {
    return (
      readdirSync(dir)
        .filter((n) => n.endsWith('.jsonl'))
        .map((n) => join(dir, n))
        .map((file) => ({ file, mtime: statSync(file).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
        .find((x) => hasTurns(x.file))?.file ?? null
    );
  } catch {
    return null;
  }
}

function subagentLines(transcript: string): TranscriptLine[] {
  const dir = join(dirname(transcript), basename(transcript, '.jsonl'), 'subagents');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith('.jsonl'))
    .flatMap((n) => parseJsonl<TranscriptLine>(readFileSync(join(dir, n), 'utf8')).map((l) => ({ ...l, isSidechain: true, agentId: l.agentId ?? basename(n, '.jsonl').slice(-8) })));
}

/** Accepts a transcript or a FoldLens journal; with no path, finds the latest for the project. */
export function loadSession(path: string | undefined, projectDir: string, store: Store): Session {
  const file = path ? resolve(path) : (findTranscript(projectDir) ?? store.sessions().find((s) => store.toolCount(s.id) > 0)?.path);
  if (!file) throw new Error('no session found: pass a transcript path, or run "foldlens xray --sample" for a demo');
  const text = readFileSync(file, 'utf8');
  const records = parseJsonl<TranscriptLine & SessionEvent>(text);
  if (records.some((r) => r.e === 'tool')) return parseJournal(records as unknown as SessionEvent[], file);
  const session = parseTranscript([...records, ...subagentLines(file)], file);
  if (session.contexts.length === 0) throw new Error(`${file} has no assistant turns or tool results (only local commands such as /context?)`);
  if (session.id) session.saved = savings(store.events(session.id, 16 << 20));
  return session;
}
