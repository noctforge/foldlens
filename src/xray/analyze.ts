import type { Config } from '../core/config.ts';
import { estimateTokens, SHELL_TOOL } from '../core/text.ts';
import { num } from '../core/transcript.ts';
import type { Context, Item, Session } from './model.ts';

export type Category = 'bash_output' | 'file_reads' | '3d_assets_structured' | 'retry_loops' | 'compounding_rereads' | 'assistant_output' | 'session_baseline' | 'other_tools';

export interface Burner {
  category: Category;
  label: string;
  count: number;
  bytes: number;
  tokens: number;
  /** Later turns that re-read this output, averaged over occurrences. */
  avgTurnsHeld: number;
  /** Compounding Impact Score: tokens × later turns that carried them. */
  impact: number;
  /** Burn in input-token equivalents, using the configured rates. */
  units: number;
  firstTurn: number;
}

export interface Loop {
  kind: 'failure' | 'edit' | 'reread';
  label: string;
  count: number;
  firstTurn: number;
  lastTurn: number;
  firstTs: number | undefined;
  lastTs: number | undefined;
  tokens: number;
  /**
   * Share of the session's reported usage spent on the turns that made the repeated calls, from
   * the second one on. A retry with a tiny output still costs a full turn. Overlaps with the
   * categories, which split the same usage by what filled the context. Null without API usage.
   */
  turnShare: number | null;
}

export interface Report {
  source: Session['source'];
  path: string;
  sessionId: string;
  start: number | undefined;
  end: number | undefined;
  turns: number;
  toolCalls: number;
  compactions: number;
  subagents: number;
  usage: Session['usage'];
  referenceCostUsd: number | null;
  totalUnits: number;
  categories: { category: Category; units: number; share: number; tokens: number; impact: number; count: number }[];
  burners: Burner[];
  loops: Loop[];
  recommendations: string[];
  saved: Session['saved'];
}

/** How many later requests carried a result that entered the context after `turn`. */
export function turnsHeld(turn: number, ctx: Pick<Context, 'turns' | 'compactions'>): number {
  const end = ctx.compactions.find((c) => c >= turn) ?? ctx.turns;
  return Math.max(0, end - turn);
}

/**
 * Burn of one output in input-token equivalents. The first later request writes it to the prompt
 * cache; each one after that re-reads it. An output nobody read again costs nothing further.
 */
export function burnUnits(tokens: number, held: number, cfg: Config): number {
  if (held <= 0) return 0;
  return tokens * (cfg.rateCacheWrite / cfg.rateInput + (held - 1) * (cfg.rateCacheRead / cfg.rateInput));
}

/** What one request cost, from its own usage record, in input-token equivalents. */
function requestUnits(u: Record<string, unknown>, cfg: Config): number {
  return num(u['input_tokens']) + (num(u['cache_creation_input_tokens']) * cfg.rateCacheWrite + num(u['cache_read_input_tokens']) * cfg.rateCacheRead + num(u['output_tokens']) * cfg.rateOutput) / cfg.rateInput;
}

const VIEW = /^(?:cat|bat|head|tail|sed|less|nl|Get-Content|gc|type)\b/i;

function categorise(item: Item, repeatFailure: boolean, repeatRead: boolean): Category {
  if (repeatFailure) return 'retry_loops';
  if (repeatRead) return 'compounding_rereads';
  if (item.structured) return '3d_assets_structured';
  if (item.tool === 'Read' || item.tool === 'Grep' || item.tool === 'Glob' || (SHELL_TOOL.test(item.tool) && VIEW.test(item.signature))) return 'file_reads';
  if (SHELL_TOOL.test(item.tool) || item.tool.includes('fl_exec')) return 'bash_output';
  return 'other_tools';
}

export function analyze(session: Session, cfg: Config): Report {
  const burners = new Map<string, Burner>();
  const add = (category: Category, label: string, turn: number, bytes: number, tokens: number, impact: number, units: number, held: number): void => {
    const key = `${category}|${label}`;
    const b = burners.get(key) ?? { category, label, count: 0, bytes: 0, tokens: 0, avgTurnsHeld: 0, impact: 0, units: 0, firstTurn: turn };
    b.avgTurnsHeld = (b.avgTurnsHeld * b.count + held) / (b.count + 1);
    b.count++;
    b.bytes += bytes;
    b.tokens += tokens;
    b.impact += impact;
    b.units += units;
    burners.set(key, b);
  };

  const loops = new Map<string, Loop>();
  const loopUnits = new Map<string, number>();
  const usedUnits = session.contexts.reduce((a, c) => a + c.output.reduce((b, o) => b + requestUnits(o.usage, cfg), 0), 0);
  let costOfCall = (_turn: number): number => 0;
  const track = (kind: Loop['kind'], key: string, item: Item, tokens: number): number => {
    const l = loops.get(key) ?? { kind, label: item.file && kind !== 'failure' ? item.file : item.signature, count: 0, firstTurn: item.turn, lastTurn: item.turn, firstTs: item.ts, lastTs: item.ts, tokens: 0, turnShare: null };
    l.count++;
    l.lastTurn = item.turn;
    l.lastTs = item.ts;
    l.tokens += tokens;
    loops.set(key, l);
    if (l.count > 1) loopUnits.set(key, (loopUnits.get(key) ?? 0) + costOfCall(item.turn));
    if (usedUnits > 0) l.turnShare = (loopUnits.get(key) ?? 0) / usedUnits;
    return l.count;
  };

  for (const ctx of session.contexts) {
    const prefix = ctx.name === 'main' ? '' : `[${ctx.name}] `;
    // Parallel calls share the cost of their turn.
    const callsIn = new Map<number, number>();
    for (const item of ctx.items) callsIn.set(item.turn, (callsIn.get(item.turn) ?? 0) + 1);
    const unitsOf = new Map(ctx.output.map((o) => [o.turn, requestUnits(o.usage, cfg)]));
    costOfCall = (turn) => (unitsOf.get(turn) ?? 0) / (callsIn.get(turn) ?? 1);
    for (const item of ctx.items) {
      const tokens = estimateTokens(item.bytes);
      const held = turnsHeld(item.turn, ctx);
      const epoch = ctx.compactions.filter((c) => c < item.turn).length;
      const nthFailure = item.errHash ? track('failure', `${ctx.name}|f|${item.errHash}`, item, tokens) : 0;
      if (item.editKey) track('edit', `${ctx.name}|e|${item.editKey}`, item, tokens);
      // Re-reading after a compaction is legitimate, so each epoch counts separately.
      const nthRead = item.contentHash && !item.editKey && item.bytes >= 1024 ? track('reread', `${ctx.name}|r|${epoch}|${item.signature}|${item.contentHash}`, item, tokens) : 0;
      const category = categorise(item, nthFailure > 1, nthRead > 1);
      add(category, prefix + (item.file && item.tool === 'Read' ? item.file : item.signature), item.turn, item.bytes, tokens, tokens * held, burnUnits(tokens, held, cfg), held);
    }
    for (const o of ctx.output) {
      const held = turnsHeld(o.turn, ctx);
      const kept = estimateTokens(o.visibleBytes);
      add('assistant_output', `${prefix}replies, thinking and tool calls`, o.turn, o.visibleBytes, o.tokens, kept * held, (o.tokens * cfg.rateOutput) / cfg.rateInput + burnUnits(kept, held, cfg), held);
    }
    if (ctx.baseline > 0) {
      const held = ctx.turns;
      add('session_baseline', `${prefix}system prompt, tool schemas, CLAUDE.md`, 1, ctx.baseline * 4, ctx.baseline, ctx.baseline * held, burnUnits(ctx.baseline, held, cfg), held);
    }
  }

  const list = [...burners.values()].sort((a, b) => b.units - a.units || b.bytes - a.bytes);
  const totalUnits = list.reduce((a, b) => a + b.units, 0);
  const byCategory = new Map<Category, Burner[]>();
  for (const b of list) byCategory.set(b.category, [...(byCategory.get(b.category) ?? []), b]);
  const categories = [...byCategory]
    .map(([category, bs]) => ({
      category,
      units: bs.reduce((a, b) => a + b.units, 0),
      share: totalUnits === 0 ? 0 : bs.reduce((a, b) => a + b.units, 0) / totalUnits,
      tokens: bs.reduce((a, b) => a + b.tokens, 0),
      impact: bs.reduce((a, b) => a + b.impact, 0),
      count: bs.reduce((a, b) => a + b.count, 0),
    }))
    .sort((a, b) => b.units - a.units);
  const loopList = [...loops.values()].filter((l) => l.count >= 3).sort((a, b) => a.firstTurn - b.firstTurn);
  const u = session.usage;
  return {
    source: session.source,
    path: session.path,
    sessionId: session.id,
    start: session.start,
    end: session.end,
    turns: session.contexts.reduce((a, c) => a + c.turns, 0),
    toolCalls: session.contexts.reduce((a, c) => a + c.items.length, 0),
    compactions: session.contexts.reduce((a, c) => a + c.compactions.length, 0),
    subagents: session.contexts.filter((c) => c.name !== 'main').length,
    usage: u,
    referenceCostUsd: u ? (u.input * cfg.rateInput + u.cacheWrite * cfg.rateCacheWrite + u.cacheRead * cfg.rateCacheRead + u.output * cfg.rateOutput) / 1e6 : null,
    totalUnits,
    categories,
    burners: list,
    loops: loopList,
    recommendations: recommend(list, categories, loopList),
    saved: session.saved,
  };
}

const short = (s: string): string => (s.length <= 60 ? s : /[\\/]/.test(s) && !s.includes(' ') ? `…${s.slice(-56)}` : `${s.slice(0, 57)}…`);

function recommend(burners: Burner[], categories: Report['categories'], loops: Loop[]): string[] {
  const top = (c: Category): Burner | undefined => burners.find((b) => b.category === c);
  // Ranked by what is realistically recoverable: loops and dumps almost entirely, fixed overhead
  // about half, normal output about a quarter.
  const advice: { units: number; text: string }[] = [];
  const share = (c: Category): number => categories.find((x) => x.category === c)?.share ?? 0;
  const units = (c: Category): number => categories.find((x) => x.category === c)?.units ?? 0;
  const pct = (c: Category): string => `${Math.round(share(c) * 100)}%`;

  const loop = loops.filter((l) => l.kind === 'failure').sort((a, b) => (b.turnShare ?? 0) - (a.turnShare ?? 0) || b.count - a.count)[0];
  if (loop) {
    const total = categories.reduce((a, c) => a + c.units, 0);
    const cost = loop.turnShare ? `, about ${Math.round(loop.turnShare * 100)}% of all usage` : '';
    advice.push({ units: Math.max(units('retry_loops'), (loop.turnShare ?? 0) * total), text: `Break the retry loop: "${short(loop.label)}" failed the same way ${loop.count} times (turns ${loop.firstTurn}-${loop.lastTurn}${cost}). Put a stop rule in the prompt: after 2 identical failures, change approach.` });
  }
  const asset = top('3d_assets_structured');
  if (asset) advice.push({ units: units('3d_assets_structured'), text: `Do not print raw assets or JSON: "${short(asset.label)}" and similar are ${pct('3d_assets_structured')} of the burn. Ask for bounds and counts, or let FoldLens fold them.` });
  const reread = top('compounding_rereads');
  if (reread) advice.push({ units: units('compounding_rereads'), text: `Stop re-reading unchanged files: "${short(reread.label)}" came back ${reread.count + 1} times. Read line ranges instead.` });
  const bash = top('bash_output');
  if (bash) advice.push({ units: units('bash_output'), text: `Quiet the noisiest command: "${short(bash.label)}" (${bash.count}×, held about ${Math.round(bash.avgTurnsHeld)} turns). Use a quiet flag or let FoldLens fold it.` });
  const read = top('file_reads');
  if (read) advice.push({ units: units('file_reads'), text: `Read less at once: "${short(read.label)}" stayed in context about ${Math.round(read.avgTurnsHeld)} turns. Search first, then read a range.` });
  const base = top('session_baseline');
  if (base && share('session_baseline') > 0.15) advice.push({ units: units('session_baseline') * 0.5, text: `Trim the fixed overhead: ${Math.round(base.tokens / 1000)}k tokens were loaded before any work and re-read every turn (${pct('session_baseline')}). Disconnect unused MCP servers and shorten CLAUDE.md.` });
  if (share('assistant_output') > 0.35) advice.push({ units: units('assistant_output') * 0.25, text: `Output is ${pct('assistant_output')} of the burn: ask for edits instead of whole-file rewrites, and batch look-ups so that fewer turns think (details: foldlens xray --turns).` });
  const other = top('other_tools');
  if (other && share('other_tools') > 0.1) advice.push({ units: units('other_tools'), text: `Check the tool "${short(other.label)}": its results are ${pct('other_tools')} of the burn.` });
  return advice.sort((a, b) => b.units - a.units).slice(0, 3).map((a) => a.text);
}
