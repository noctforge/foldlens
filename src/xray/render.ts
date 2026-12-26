import { fmtBytes, fmtTokens, sanitizeInline } from '../core/text.ts';
import type { Report } from './analyze.ts';

const NAMES: Record<string, string> = {
  bash_output: 'Shell output',
  file_reads: 'File reads',
  '3d_assets_structured': '3D/JSON assets',
  retry_loops: 'Retry loops',
  compounding_rereads: 'Repeat reads',
  assistant_output: 'Claude output',
  session_baseline: 'Fixed overhead',
  other_tools: 'Other tools',
};

export const pct = (x: number): string => `${x > 0 && x < 0.01 ? '<1' : Math.round(x * 100)}%`;
const isRepeat = (c: string): string => (c === 'compounding_rereads' || c === 'retry_loops' ? 'again: ' : '');
export const label = (s: string, max: number): string => {
  const clean = sanitizeInline(s, 400);
  if (clean.length <= max) return clean;
  // Paths are recognised by their end, commands by their start.
  return !clean.replace(/^again: /, '').includes(' ') && /[\\/]/.test(clean) ? `…${clean.slice(-(max - 1))}` : `${clean.slice(0, max - 1)}…`;
};
const duration = (r: Report): string => {
  if (r.start === undefined || r.end === undefined) return '?';
  const min = Math.round((r.end - r.start) / 60_000);
  return min < 60 ? `${min}m` : `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}m`;
};
const clock = (r: Report, ts: number | undefined): string => {
  if (ts === undefined || r.start === undefined) return '';
  const min = Math.round((ts - r.start) / 60_000);
  return `+${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}`;
};

export function wrap(text: string, width: number, indent: string): string {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + word.length + 1 > width) {
      out.push(line);
      line = indent + word;
    } else line = line ? `${line} ${word}` : word;
  }
  return [...out, line].join('\n');
}

const LOOP_NAMES = { failure: 'same error', edit: 'same edit', reread: 'same output' };

/** Fits a phone terminal: at most 46 columns. */
export function renderText(r: Report): string {
  const W = 46;
  const out = [
    'FoldLens X-Ray',
    `${duration(r)} | ${r.turns} turns | ${r.toolCalls} tool calls`,
    ...(r.compactions || r.subagents ? [`${r.compactions} compactions | ${r.subagents} subagents`] : []),
  ];
  if (r.usage) {
    out.push(`re-read from cache: ${fmtTokens(r.usage.cacheRead)} tokens`, `written: ${fmtTokens(r.usage.cacheWrite + r.usage.input)} | output: ${fmtTokens(r.usage.output)}`, `API-equivalent: $${r.referenceCostUsd!.toFixed(2)} (reference only)`);
  }
  out.push('', 'WHERE IT WENT');
  for (const c of r.categories.filter((x) => x.share >= 0.005)) out.push(`${NAMES[c.category]!.padEnd(15)} ${'█'.repeat(Math.max(1, Math.round(c.share * 20))).padEnd(20)} ${pct(c.share).padStart(4)}`);
  out.push('', 'TOP BURNERS (size, turns held)');
  r.burners
    .filter((b) => b.category !== 'session_baseline' && b.category !== 'assistant_output' && b.units > 0)
    .slice(0, 6)
    .forEach((b, i) => out.push(`${i + 1}. ${label(isRepeat(b.category) + b.label, W - 3)}`, `   ${pct(b.units / r.totalUnits)} | ${fmtBytes(b.bytes)}${b.count > 1 ? ` in ${b.count}×` : ''} | ~${Math.round(b.avgTurnsHeld)} turns | impact ${fmtTokens(b.impact)}`));
  if (r.loops.length) {
    out.push('', 'LOOPS');
    for (const l of [...r.loops].sort((a, b) => b.count - a.count).slice(0, 6).sort((a, b) => a.firstTurn - b.firstTurn)) {
      out.push(`${clock(r, l.firstTs).padEnd(6)} ${l.count}× ${LOOP_NAMES[l.kind]}, turns ${l.firstTurn}-${l.lastTurn}`, `       ${label(l.label, W - 7)}`);
      if (l.turnShare !== null && l.turnShare >= 0.01) out.push(`       repeat turns: ${pct(l.turnShare)} of all usage`);
    }
  }
  if (r.recommendations.length) out.push('', 'FIX FIRST', ...r.recommendations.map((x, i) => wrap(`${i + 1}. ${x}`, W, '   ')));
  if (r.saved && (r.saved.folds || r.saved.alerts)) out.push('', 'FOLDLENS THIS SESSION', `${r.saved.folds} folds, ${fmtBytes(r.saved.bytes)} kept out of context`, `${fmtTokens(r.saved.tokenTurns)} re-read tokens avoided`, `${r.saved.alerts} advisories`);
  return `${out.join('\n')}\n`;
}

export function renderMarkdown(r: Report): string {
  const cell = (s: string): string => s.replaceAll('|', '\\|');
  const out = [
    '# FoldLens X-Ray',
    '',
    `**${duration(r)}**, ${r.turns} turns, ${r.toolCalls} tool calls, ${r.compactions} compactions, ${r.subagents} subagents.`,
    ...(r.usage ? ['', `Tokens: ${fmtTokens(r.usage.cacheRead)} re-read from cache, ${fmtTokens(r.usage.cacheWrite + r.usage.input)} written, ${fmtTokens(r.usage.output)} output. API-equivalent $${r.referenceCostUsd!.toFixed(2)} (reference only).`] : []),
    '',
    '## Where it went',
    '',
    '| Category | Share | Calls | Tokens | Impact (tokens × turns) |',
    '|---|---:|---:|---:|---:|',
    ...r.categories.map((c) => `| ${NAMES[c.category]} | ${pct(c.share)} | ${c.count} | ${fmtTokens(c.tokens)} | ${fmtTokens(c.impact)} |`),
    '',
    '## Top burners',
    '',
    '| # | What | Share | Size | Turns held | Impact |',
    '|---:|---|---:|---:|---:|---:|',
    ...r.burners.filter((b) => b.units > 0).slice(0, 10).map((b, i) => `| ${i + 1} | ${cell(label(isRepeat(b.category) + b.label, 70))}${b.count > 1 ? ` (${b.count}×)` : ''} | ${pct(b.units / r.totalUnits)} | ${fmtBytes(b.bytes)} | ~${Math.round(b.avgTurnsHeld)} | ${fmtTokens(b.impact)} |`),
  ];
  if (r.loops.length) out.push('', '## Loops', '', ...r.loops.slice(0, 15).map((l) => `- ${clock(r, l.firstTs)} turns ${l.firstTurn}-${l.lastTurn}: **${l.count}× ${LOOP_NAMES[l.kind]}** ${cell(label(l.label, 80))}${l.turnShare !== null && l.turnShare >= 0.01 ? ` (${pct(l.turnShare)} of all usage)` : ''}`));
  if (r.recommendations.length) out.push('', '## What to fix first', '', ...r.recommendations.map((x, i) => `${i + 1}. ${x}`));
  if (r.saved) out.push('', '## FoldLens this session', '', `${r.saved.folds} folds, ${fmtBytes(r.saved.bytes)} kept out of context, ${fmtTokens(r.saved.tokenTurns)} re-read tokens avoided, ${r.saved.alerts} advisories.`);
  return `${out.join('\n')}\n`;
}

/** Bounded so that --json stays usable on very long sessions. */
export const toJson = (r: Report): string => JSON.stringify({ ...r, burners: r.burners.slice(0, 50), loops: r.loops.slice(0, 50) }, null, 2);
