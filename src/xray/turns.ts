/**
 * Turn audit: what each kind of token weighed, and which turns look avoidable. The weights are the
 * public API prices of Claude Opus 5.6 relative to a cache read. They are a proxy: how Claude
 * subscriptions count usage is not published.
 */
import type { Config } from '../core/config.ts';
import { estimateTokens, fmtTokens, sanitizeInline, SHELL_TOOL } from '../core/text.ts';
import { contextTokens, num } from '../core/transcript.ts';
import type { Context, Item, Output, Session } from './model.ts';
import { label, pct, wrap } from './render.ts';

/** Per MTok: output $20, 1-hour cache write $8, 5-minute cache write $5, input $4, cache read $0.20. */
export const WEIGHTS = Object.freeze({ output: 100, cacheWrite1h: 40, cacheWrite5m: 25, input: 20, cacheRead: 1 });
export const WEIGHTS_NOTE = 'Proxy weights from public Opus 5.6 API prices (cache read = 1x). Not the subscription formula, which is not published.';

export const CHAIN_MIN_TURNS = 5;
const DEAD_END_MIN = 3;
/** The longest cache lifetime is an hour; its end is near enough from here on. */
const IDLE_GAP_MS = 54 * 60_000;
const SHORT_TTL_MS = 5 * 60_000;
const BUST_MIN_TOKENS = 10_000;
/** What a fresh window is assumed to load on top of the first request: STATE.md and the active files. */
export const FRESH_WORKING_SET = 20_000;

export interface Bucket {
  name: 'output_and_thinking' | 'cache_write' | 'fresh_input' | 'cache_read';
  tokens: number;
  units: number;
  share: number;
}

export interface Chain {
  context: string;
  firstTurn: number;
  lastTurn: number;
  turns: number;
  calls: number;
  /** Different calls among them. One means the same call was simply repeated. */
  distinct: number;
  /** Turns, and weighted units, that one batch in place of the whole chain would have avoided. */
  avoidableTurns: number;
  avoidableUnits: number;
  examples: string[];
}

export interface DeadEndRepeat {
  context: string;
  label: string;
  attempts: number;
  firstTurn: number;
  lastTurn: number;
  /** Attempts made in a later epoch than the first one: the error was known and then forgotten. */
  afterCompaction: number;
  /** Cost of the turns from the second attempt on. */
  units: number;
}

export interface CacheBust {
  context: string;
  turn: number;
  gapMs: number | undefined;
  lostTokens: number;
  units: number;
  cause: 'idle over 54 min' | 'idle over 5 min' | 'model changed' | 'prefix changed';
}

export interface TurnReport {
  path: string;
  weights: typeof WEIGHTS;
  note: string;
  turns: number;
  totalUnits: number;
  buckets: Bucket[];
  /** Null when the transcript does not report it. */
  thinkingTokens: number | null;
  otherModels: string[];
  chains: Chain[];
  deadEnds: DeadEndRepeat[];
  cacheBusts: CacheBust[];
  /** Idle gaps over 54 minutes, whether or not the cache was lost. */
  idleGaps: number;
  contextRot: { threshold: number; turns: number; freshTokens: number; excessUnits: number; restartUnits: number; netUnits: number };
  advice: string[];
}

interface Weighed {
  output: number;
  write: number;
  input: number;
  read: number;
  total: number;
}

const writeTokens = (u: Record<string, unknown>): { total: number; hour: number } => {
  const total = num(u['cache_creation_input_tokens']);
  const split = u['cache_creation'];
  const hour = typeof split === 'object' && split !== null ? num((split as Record<string, unknown>)['ephemeral_1h_input_tokens']) : 0;
  return { total, hour: Math.min(hour, total) };
};

/** Cache writes without a reported lifetime count as 5-minute ones, the cheaper kind. */
export function weigh(u: Record<string, unknown>): Weighed {
  const w = writeTokens(u);
  const output = num(u['output_tokens']) * WEIGHTS.output;
  const write = w.hour * WEIGHTS.cacheWrite1h + (w.total - w.hour) * WEIGHTS.cacheWrite5m;
  const input = num(u['input_tokens']) * WEIGHTS.input;
  const read = num(u['cache_read_input_tokens']) * WEIGHTS.cacheRead;
  return { output, write, input, read, total: output + write + input + read };
}

const LOOK = /^(?:ls|tree|cat|bat|head|tail|nl|less|grep|egrep|rg|ag|find|fd|wc|stat|file|du|df|jq|yq|cut|sort|uniq|tr|column|echo|pwd|which|env|printenv|date|diff|cmp|sha\d*sum|md5sum|sed -n|git (?:status|diff|log|show|ls-files|blame|grep|rev-parse|branch|remote)|node (?:-v|--version))\b|^(?:Get-(?:Content|ChildItem|Item|Location|Command|Date|FileHash)|gc|gci|dir|type|Test-Path|Select-String|sls|findstr|Select-Object|select|Measure-Object|Sort-Object|Format-(?:Table|List)|Out-String|Write-Output)(?![\w-])/i;
const CHECK = /^(?:(?:npm|pnpm|yarn|bun)(?: run)? (?:test|lint|build|check|typecheck|tsc)|npx (?:tsc|eslint|vitest|jest|prettier --check)|tsc|eslint|vitest|jest|pytest|python\d? -m pytest|go (?:test|vet|build)|cargo (?:test|check|clippy|build)|ruff|mypy|make (?:test|check|lint))\b/;

/** A step that a batch could hold: it looks at something or checks it, and changes no source. */
export function isInspection(item: Pick<Item, 'tool' | 'signature'>): boolean {
  if (/^(?:Read|Grep|Glob|LS)$/.test(item.tool)) return true;
  if (!SHELL_TOOL.test(item.tool)) return false;
  const s = item.signature.replace(/[\d#*]?>\s*(?:\/dev\/null|\$null)|[#*]?>&#?/g, ' ');
  if (/>|\$\(|`|-delete\b|-exec\b|--output\b/.test(s)) return false;
  return s.split(/&&|\|\||[;|]/).map((p) => p.trim()).filter(Boolean).every((p) => LOOK.test(p) || CHECK.test(p));
}

const nameOf = (item: Item): string => sanitizeInline(item.signature, 80);

function byTurn(ctx: Context): Map<number, Item[]> {
  const map = new Map<number, Item[]>();
  for (const i of ctx.items) map.set(i.turn, [...(map.get(i.turn) ?? []), i]);
  return map;
}

function findDeadEnds(ctx: Context, items: Map<number, Item[]>, units: Map<number, number>): { found: DeadEndRepeat[]; repeats: Set<Item> } {
  const groups = new Map<string, Item[]>();
  for (const i of ctx.items) {
    if (i.ok) continue;
    // The same file failing in different words is one dead end; a command is judged by its error.
    const key = i.file ? `file:${i.tool}:${i.file}` : `err:${i.errHash}`;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  const epoch = (turn: number): number => ctx.compactions.filter((c) => c < turn).length;
  const found: DeadEndRepeat[] = [];
  const repeats = new Set<Item>();
  for (const g of groups.values()) {
    if (g.length < DEAD_END_MIN) continue;
    const first = g[0]!;
    const again = g.slice(1);
    for (const i of again) repeats.add(i);
    found.push({
      context: ctx.name,
      label: nameOf(first),
      attempts: g.length,
      firstTurn: first.turn,
      lastTurn: g.at(-1)!.turn,
      afterCompaction: again.filter((i) => epoch(i.turn) > epoch(first.turn)).length,
      units: again.reduce((a, i) => a + (units.get(i.turn) ?? 0) / (items.get(i.turn)?.length ?? 1), 0),
    });
  }
  return { found, repeats };
}

function findChains(ctx: Context, items: Map<number, Item[]>, repeats: Set<Item>): Chain[] {
  const chains: Chain[] = [];
  let run: Output[] = [];
  const flush = (): void => {
    if (run.length >= CHAIN_MIN_TURNS) {
      const calls = run.flatMap((o) => items.get(o.turn)!);
      chains.push({
        context: ctx.name,
        firstTurn: run[0]!.turn,
        lastTurn: run.at(-1)!.turn,
        turns: run.length,
        calls: calls.length,
        distinct: new Set(calls.map((i) => i.signature)).size,
        avoidableTurns: run.length - 1,
        // Of each later turn, a batch still has to write the call itself, and its result still enters
        // the context. What goes away is the rest of the output and one more read of the context.
        avoidableUnits: run.slice(1).reduce((a, o) => a + Math.max(0, o.tokens - estimateTokens(o.visibleBytes)) * WEIGHTS.output + weigh(o.usage).read, 0),
        examples: [...new Set(calls.map(nameOf))].slice(0, 3),
      });
    }
    run = [];
  };
  for (const o of ctx.output) {
    const calls = items.get(o.turn) ?? [];
    if (calls.length > 0 && calls.every((i) => isInspection(i) && !repeats.has(i))) run.push(o);
    else flush();
    // A new prompt or a compaction is a real boundary: nobody could have batched across it.
    if (ctx.prompts.includes(o.turn) || ctx.compactions.includes(o.turn)) flush();
  }
  flush();
  return chains;
}

function findCacheBusts(ctx: Context): { found: CacheBust[]; idleGaps: number } {
  const found: CacheBust[] = [];
  let idleGaps = 0;
  for (let k = 1; k < ctx.output.length; k++) {
    const prev = ctx.output[k - 1]!;
    const cur = ctx.output[k]!;
    const gapMs = prev.end !== undefined && cur.start !== undefined ? cur.start - prev.end : undefined;
    const idle = gapMs !== undefined && gapMs > IDLE_GAP_MS;
    if (idle) idleGaps++;
    if (ctx.compactions.includes(prev.turn)) continue;
    const cached = num(prev.usage['cache_read_input_tokens']) + num(prev.usage['cache_creation_input_tokens']);
    const read = num(cur.usage['cache_read_input_tokens']);
    // A shorter context (an edited or cleared conversation) needs less cache; that is not a loss.
    const lost = Math.min(cached, contextTokens(cur.usage)) - read;
    if (lost < BUST_MIN_TOKENS || read > cached / 2) continue;
    const w = writeTokens(cur.usage);
    const rewrite = w.total > 0 ? (w.hour * WEIGHTS.cacheWrite1h + (w.total - w.hour) * WEIGHTS.cacheWrite5m) / w.total : WEIGHTS.input;
    const shortTtl = writeTokens(prev.usage).hour === 0;
    found.push({
      context: ctx.name,
      turn: cur.turn,
      gapMs,
      lostTokens: lost,
      units: lost * (rewrite - WEIGHTS.cacheRead),
      cause: idle ? 'idle over 54 min' : prev.model !== cur.model ? 'model changed' : shortTtl && gapMs !== undefined && gapMs > SHORT_TTL_MS ? 'idle over 5 min' : 'prefix changed',
    });
  }
  return { found, idleGaps };
}

/** Re-reading above the threshold against a fresh window, less the cost of loading that window. */
function contextRot(contexts: Context[], threshold: number): TurnReport['contextRot'] {
  let turns = 0;
  let excessUnits = 0;
  let restartUnits = 0;
  let freshTokens = 0;
  for (const ctx of contexts) {
    const fresh = ctx.baseline + FRESH_WORKING_SET;
    let above = false;
    for (const o of ctx.output) {
      const over = contextTokens(o.usage) > threshold;
      if (over) {
        turns++;
        freshTokens = Math.max(freshTokens, fresh);
        excessUnits += Math.max(0, num(o.usage['cache_read_input_tokens']) - fresh) * WEIGHTS.cacheRead;
        if (!above) restartUnits += fresh * (writeTokens(o.usage).hour > 0 ? WEIGHTS.cacheWrite1h : WEIGHTS.cacheWrite5m);
      }
      above = over;
    }
  }
  return { threshold, turns, freshTokens, excessUnits, restartUnits, netUnits: Math.max(0, excessUnits - restartUnits) };
}

export function analyzeTurns(session: Session, cfg: Config): TurnReport {
  if (session.source !== 'transcript') throw new Error('--turns needs a Claude Code transcript: the FoldLens journal has no token usage. Pass the path of a session .jsonl');
  const outputs = session.contexts.flatMap((c) => c.output);
  const weighed = outputs.map((o) => weigh(o.usage));
  const totalUnits = weighed.reduce((a, w) => a + w.total, 0);
  const sum = (key: string): number => outputs.reduce((a, o) => a + num(o.usage[key]), 0);
  const bucket = (name: Bucket['name'], tokens: number, units: number): Bucket => ({ name, tokens, units, share: totalUnits === 0 ? 0 : units / totalUnits });
  const add = (f: (w: Weighed) => number): number => weighed.reduce((a, w) => a + f(w), 0);
  const thinking = outputs.map((o) => (o.usage['output_tokens_details'] as Record<string, unknown> | null | undefined)?.['thinking_tokens']).filter((t): t is number => typeof t === 'number');

  const chains: Chain[] = [];
  const deadEnds: DeadEndRepeat[] = [];
  const cacheBusts: CacheBust[] = [];
  let idleGaps = 0;
  for (const ctx of session.contexts) {
    const items = byTurn(ctx);
    const units = new Map(ctx.output.map((o) => [o.turn, weigh(o.usage).total]));
    const dead = findDeadEnds(ctx, items, units);
    deadEnds.push(...dead.found);
    chains.push(...findChains(ctx, items, dead.repeats));
    const busts = findCacheBusts(ctx);
    cacheBusts.push(...busts.found);
    idleGaps += busts.idleGaps;
  }
  const report: Omit<TurnReport, 'advice'> = {
    path: session.path,
    weights: WEIGHTS,
    note: WEIGHTS_NOTE,
    turns: outputs.length,
    totalUnits,
    buckets: [
      bucket('output_and_thinking', sum('output_tokens'), add((w) => w.output)),
      bucket('cache_write', sum('cache_creation_input_tokens'), add((w) => w.write)),
      bucket('fresh_input', sum('input_tokens'), add((w) => w.input)),
      bucket('cache_read', sum('cache_read_input_tokens'), add((w) => w.read)),
    ],
    thinkingTokens: thinking.length ? thinking.reduce((a, b) => a + b, 0) : null,
    otherModels: [...new Set(outputs.map((o) => o.model).filter((m): m is string => m !== undefined && m !== '<synthetic>' && !m.startsWith('claude-opus-5-6')))],
    chains: chains.sort((a, b) => b.avoidableUnits - a.avoidableUnits),
    deadEnds: deadEnds.sort((a, b) => b.units - a.units),
    cacheBusts: cacheBusts.sort((a, b) => b.units - a.units),
    idleGaps,
    contextRot: contextRot(session.contexts, cfg.contextAlertTokens),
  };
  return { ...report, advice: advise(report) };
}

const total = (xs: { units: number }[]): number => xs.reduce((a, x) => a + x.units, 0);

function advise(r: Omit<TurnReport, 'advice'>): string[] {
  const chainUnits = r.chains.reduce((a, c) => a + c.avoidableUnits, 0);
  const options: { units: number; text: string }[] = [
    { units: chainUnits, text: `Batch look-ups: ${r.chains.length} chain${r.chains.length === 1 ? '' : 's'} of single reads and checks could each have been one "foldlens batch" call.` },
    { units: total(r.deadEnds), text: 'Stop repeating dead ends: record them with "foldlens ledger add" and run "foldlens ledger check" before a retry.' },
    { units: total(r.cacheBusts), text: r.cacheBusts.some((b) => b.cause === 'idle over 54 min') ? 'Avoid cold restarts: before a break over 54 minutes run "foldlens handoff", then continue in a fresh window from STATE.md.' : 'Keep the cached prefix stable: do not change model, tools or MCP servers in the middle of a session.' },
    { units: r.contextRot.netUnits, text: `Restart earlier: above ${fmtTokens(r.contextRot.threshold)} tokens, run "foldlens handoff" and continue in a fresh window.` },
  ];
  return options.filter((o) => o.units > 0).sort((a, b) => b.units - a.units).map((o) => o.text).slice(0, 3);
}

const BUCKETS: Record<Bucket['name'], [string, string]> = {
  output_and_thinking: ['Output+thinking', '100x'],
  cache_write: ['Cache write', '25x/40x'],
  fresh_input: ['Fresh input', '20x'],
  cache_read: ['Cache read', '1x'],
};
const where = (context: string): string => (context === 'main' ? '' : ` [${sanitizeInline(context, 14)}]`);

/** Fits a phone terminal, like the main report: at most 46 columns. */
export function renderTurns(r: TurnReport): string {
  const W = 46;
  const share = (units: number): string => pct(r.totalUnits === 0 ? 0 : units / r.totalUnits);
  const out = ['FoldLens X-Ray: turns', `${r.turns} turns | ${fmtTokens(r.totalUnits)} weighted units`, wrap(r.note, W, '')];
  if (r.otherModels.length) out.push(wrap(`Also used: ${r.otherModels.map((m) => sanitizeInline(m, 40)).join(', ')}, weighed as Opus 5.6.`, W, ''));
  out.push('', 'WEIGHTED USAGE (tokens x weight)');
  for (const b of r.buckets) out.push(`${BUCKETS[b.name][0].padEnd(16)}${BUCKETS[b.name][1].padEnd(8)}${fmtTokens(b.tokens).padStart(7)} ${fmtTokens(b.units).padStart(7)} ${pct(b.share).padStart(4)}`);
  if (r.thinkingTokens !== null) out.push(`  of which thinking: ${fmtTokens(r.thinkingTokens)} tokens`);

  out.push('', `SEQUENTIAL CHAINS (${CHAIN_MIN_TURNS}+ look-up turns)`);
  if (r.chains.length === 0) out.push('none');
  else {
    const turns = r.chains.reduce((a, c) => a + c.avoidableTurns, 0);
    out.push(`${r.chains.length} found | up to ${turns} thinking bursts`, `avoidable, up to ${share(r.chains.reduce((a, c) => a + c.avoidableUnits, 0))} of usage`);
    for (const c of r.chains.slice(0, 4)) out.push(`turns ${c.firstTurn}-${c.lastTurn}${where(c.context)}: ${c.calls} calls, ${c.distinct === 1 ? 'all the same' : '1 batch'}`, `  ${label(c.examples.join('; '), W - 2)}`);
  }

  out.push('', 'DEAD-END REPEATS');
  if (r.deadEnds.length === 0) out.push('none');
  for (const d of r.deadEnds.slice(0, 5)) out.push(`${d.attempts}×, turns ${d.firstTurn}-${d.lastTurn}${where(d.context)}, ${share(d.units)} of usage`, `  ${label(d.label, W - 2)}`, ...(d.afterCompaction ? [`  ${d.afterCompaction} of them after a compaction`] : []));

  out.push('', 'CACHE BUSTS');
  if (r.cacheBusts.length === 0) out.push('none');
  for (const b of r.cacheBusts.slice(0, 5)) out.push(`turn ${b.turn}${where(b.context)}: ${fmtTokens(b.lostTokens)} re-sent, ${share(b.units)}`, `  ${b.cause}${b.gapMs !== undefined && b.gapMs > SHORT_TTL_MS ? ` (gap ${Math.round(b.gapMs / 60_000)} min)` : ''}`);
  if (r.idleGaps) out.push(`idle gaps over 54 min: ${r.idleGaps}`);

  const rot = r.contextRot;
  out.push('', `CONTEXT OVER ${fmtTokens(rot.threshold)}`);
  if (rot.turns === 0) out.push('no turns');
  else out.push(`${rot.turns} turns, ${fmtTokens(rot.excessUnits)} extra re-reads (${share(rot.excessUnits)})`, wrap(`against a fresh window of about ${fmtTokens(rot.freshTokens)}; after paying ${fmtTokens(rot.restartUnits)} to load it, ${fmtTokens(rot.netUnits)} net`, W, ''));

  if (r.advice.length) out.push('', 'SAVE TURNS', ...r.advice.map((a, i) => wrap(`${i + 1}. ${a}`, W, '   ')));
  out.push('', wrap('Estimates are upper bounds and can overlap: some look-ups depend on the one before.', W, ''));
  return `${out.join('\n')}\n`;
}

export function renderTurnsMarkdown(r: TurnReport): string {
  const cell = (s: string): string => sanitizeInline(s, 90).replaceAll('|', '\\|');
  const share = (units: number): string => pct(r.totalUnits === 0 ? 0 : units / r.totalUnits);
  const table = (title: string, head: string[], rows: (string | number)[][]): string[] => ['', `## ${title}`, '', ...(rows.length ? [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((x) => `| ${x.join(' | ')} |`)] : ['None.'])];
  const rot = r.contextRot;
  return [
    '# FoldLens X-Ray: turns',
    '',
    `**${r.turns} turns**, ${fmtTokens(r.totalUnits)} weighted units. ${r.note}`,
    ...table('Weighted usage', ['Bucket', 'Weight', 'Tokens', 'Units', 'Share'], r.buckets.map((b) => [BUCKETS[b.name][0], BUCKETS[b.name][1], fmtTokens(b.tokens), fmtTokens(b.units), pct(b.share)])),
    ...table('Sequential chains', ['Turns', 'Calls', 'Avoidable turns', 'Avoidable', 'Examples'], r.chains.slice(0, 10).map((c) => [`${c.firstTurn}-${c.lastTurn}${where(c.context)}`, c.calls, c.avoidableTurns, share(c.avoidableUnits), cell(c.examples.join('; '))])),
    ...table('Dead-end repeats', ['Turns', 'Attempts', 'After compaction', 'Cost', 'What'], r.deadEnds.slice(0, 10).map((d) => [`${d.firstTurn}-${d.lastTurn}${where(d.context)}`, d.attempts, d.afterCompaction, share(d.units), cell(d.label)])),
    ...table('Cache busts', ['Turn', 'Cause', 'Tokens re-sent', 'Cost'], r.cacheBusts.slice(0, 10).map((b) => [`${b.turn}${where(b.context)}`, b.cause, fmtTokens(b.lostTokens), share(b.units)])),
    '',
    `## Context over ${fmtTokens(rot.threshold)}`,
    '',
    rot.turns ? `${rot.turns} turns, ${fmtTokens(rot.excessUnits)} extra re-reads against a fresh window of about ${fmtTokens(rot.freshTokens)}; net of loading it, ${fmtTokens(rot.netUnits)}.` : 'No turns.',
    ...(r.advice.length ? ['', '## Save turns', '', ...r.advice.map((a, i) => `${i + 1}. ${a}`)] : []),
    '',
    'Estimates are upper bounds and can overlap: some look-ups depend on the one before.',
    '',
  ].join('\n');
}

export const turnsToJson = (r: TurnReport): string => JSON.stringify({ ...r, chains: r.chains.slice(0, 50), deadEnds: r.deadEnds.slice(0, 50), cacheBusts: r.cacheBusts.slice(0, 50) }, null, 2);
