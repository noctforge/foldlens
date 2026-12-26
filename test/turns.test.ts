import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEFAULTS } from '../src/core/config.ts';
import type { TranscriptLine } from '../src/core/transcript.ts';
import { parseJsonl } from '../src/store/store.ts';
import { analyze } from '../src/xray/analyze.ts';
import { parseJournal, parseTranscript } from '../src/xray/model.ts';
import { analyzeTurns, FRESH_WORKING_SET, isInspection, renderTurns, renderTurnsMarkdown, turnsToJson, weigh, WEIGHTS } from '../src/xray/turns.ts';
import { cfg } from './helpers.ts';

interface Turn {
  /** Minutes since the turn before. */
  after?: number;
  calls?: { name?: string; command?: string; file?: string; error?: string }[];
  out?: number;
  read?: number;
  write?: number;
  hour?: boolean;
  model?: string;
  /** What comes after this turn. */
  then?: 'compact' | 'prompt';
}

function transcript(turns: Turn[]): TranscriptLine[] {
  const lines: TranscriptLine[] = [{ type: 'user', message: { content: 'Do the task.' } }];
  let ms = Date.UTC(2026, 11, 1);
  turns.forEach((turn, i) => {
    ms += (turn.after ?? 1) * 60_000;
    const timestamp = new Date(ms).toISOString();
    const write = turn.write ?? 100;
    const usage = { input_tokens: 2, output_tokens: turn.out ?? 1000, cache_read_input_tokens: turn.read ?? 50_000, cache_creation_input_tokens: write, ...(turn.hour ? { cache_creation: { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 } } : {}) };
    const calls = turn.calls ?? [];
    const content = calls.map((c, k) => ({ type: 'tool_use', id: `t${i}-${k}`, name: c.name ?? 'Bash', input: c.file ? { file_path: c.file } : { command: c.command } }));
    lines.push({ type: 'assistant', timestamp, message: { id: `m${i}`, model: turn.model ?? 'claude-opus-5-6', content, usage } });
    calls.forEach((c, k) => lines.push({ type: 'user', timestamp, message: { content: [{ type: 'tool_result', tool_use_id: `t${i}-${k}`, content: c.error ?? 'ok', is_error: c.error !== undefined }] } }));
    if (turn.then === 'compact') lines.push({ type: 'system', subtype: 'compact_boundary', timestamp });
    if (turn.then === 'prompt') lines.push({ type: 'user', timestamp, message: { content: 'Now something else.' } });
  });
  return lines;
}
const audit = (turns: Turn[], over = {}) => analyzeTurns(parseTranscript(transcript(turns)), cfg(over));
const look = (i: number): Turn => ({ calls: [{ name: 'Read', file: `/w/${'abcdefghijklmno'[i]}.ts` }] });
const work: Turn = { calls: [{ name: 'Edit', file: '/w/x.ts' }] };

test('turns: weights are the default prices relative to a cache read', () => {
  const rel = (rate: number): number => Math.round(rate / DEFAULTS.rateCacheRead);
  assert.deepEqual({ ...WEIGHTS }, { output: rel(DEFAULTS.rateOutput), cacheWrite1h: 40, cacheWrite5m: rel(DEFAULTS.rateCacheWrite), input: rel(DEFAULTS.rateInput), cacheRead: 1 });
  assert.equal(WEIGHTS.cacheWrite1h, 2 * WEIGHTS.input);
});

test('turns: four buckets, both cache lifetimes, and shares that add up', () => {
  assert.deepEqual(weigh({ input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 3000, cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 60, ephemeral_5m_input_tokens: 40 } }), { output: 2000, write: 60 * 40 + 40 * 25, input: 200, read: 3000, total: 8600 });
  assert.equal(weigh({ cache_creation_input_tokens: 100 }).write, 2500);
  assert.equal(weigh({ output_tokens: 'x', cache_creation: null }).total, 0);
  const r = audit([{ out: 100, read: 0, write: 1000 }, { out: 300, read: 1000, write: 200, hour: true }]);
  assert.deepEqual(r.buckets.map((b) => [b.name, b.tokens, b.units]), [['output_and_thinking', 400, 40_000], ['cache_write', 1200, 25_000 + 8000], ['fresh_input', 4, 80], ['cache_read', 1000, 1000]]);
  assert.equal(r.totalUnits, 74_080);
  assert.ok(Math.abs(r.buckets.reduce((a, b) => a + b.share, 0) - 1) < 1e-9);
  assert.equal(r.thinkingTokens, null);
  const lines = transcript([{}]);
  (lines[1]!.message!.usage as Record<string, unknown>)['output_tokens_details'] = { thinking_tokens: 700 };
  assert.equal(analyzeTurns(parseTranscript(lines), cfg()).thinkingTokens, 700);
});

test('turns: a chain needs five look-up turns in a row, and its saving is what a batch would not spend', () => {
  assert.equal(audit([work, look(0), look(1), look(2), look(3), work]).chains.length, 0);
  const [c, ...rest] = audit([work, look(0), look(1), look(2), look(3), look(4), look(5), work]).chains;
  assert.equal(rest.length, 0);
  assert.deepEqual([c!.firstTurn, c!.lastTurn, c!.turns, c!.calls, c!.distinct, c!.avoidableTurns], [2, 7, 6, 6, 6, 5]);
  // Each later turn: 1000 output tokens less the ~6 of the call itself, and one read of 50k.
  const call = Math.ceil(JSON.stringify({ file_path: '/w/a.ts' }).length / 4);
  assert.equal(c!.avoidableUnits, 5 * ((1000 - call) * 100 + 50_000));
});

test('turns: chains stop at edits, prompts, compactions and existing batches; parallel calls are one turn', () => {
  const three = [look(0), look(1), look(2)];
  assert.equal(audit([...three, work, ...three]).chains.length, 0);
  assert.equal(audit([look(0), look(1), { ...look(2), then: 'prompt' }, ...three]).chains.length, 0);
  assert.equal(audit([look(0), look(1), { ...look(2), then: 'compact' }, ...three]).chains.length, 0);
  assert.equal(audit([...three, { calls: [{ command: 'node .claude/hooks/foldlens/foldlens.mjs batch x.json' }] }, ...three]).chains.length, 0);
  assert.equal(audit([{ calls: [...three, ...three].flatMap((x) => x.calls!) }]).chains.length, 0, 'six parallel reads already share a turn');
});

test('turns: only look-ups and checks count as batchable', () => {
  const bash = (signature: string): boolean => isInspection({ tool: 'Bash', signature });
  for (const s of ['ls -la', 'cat a | grep b | wc -l', 'git diff --stat', 'npm test', 'npx tsc --noEmit', 'rg foo src', 'find . -name "*.ts"', 'cat x #>/dev/null', 'sed -n #,#p a.ts', 'ls && git status']) assert.ok(bash(s), s);
  for (const s of ['rm -rf x', 'git commit -m x', 'cat a > b', 'npm install', 'sed -i s/a/b/ x', 'ls; rm x', 'find . -delete', 'find . -exec rm {} +', 'echo $(rm x)', 'node render.mjs', 'git push', 'mkdir x && ls']) assert.ok(!bash(s), s);
  assert.ok(isInspection({ tool: 'Grep', signature: 'Grep' }));
  assert.ok(!isInspection({ tool: 'Edit', signature: 'Edit x' }));
});

test('turns: dead ends count the repeats, also after a compaction, and are not chains', () => {
  const fail: Turn = { calls: [{ command: 'npm test', error: 'TypeError: the very same failure again' }], out: 500, read: 1000, write: 0 };
  const r = audit([fail, fail, { ...fail, then: 'compact' }, fail, fail, work]);
  assert.equal(r.deadEnds.length, 1);
  const d = r.deadEnds[0]!;
  assert.deepEqual([d.attempts, d.firstTurn, d.lastTurn, d.afterCompaction, d.label], [5, 1, 5, 2, 'npm test']);
  assert.equal(d.units, 4 * (500 * 100 + 1000 + 40));
  assert.equal(r.chains.length, 0);
  assert.equal(audit([fail, fail]).deadEnds.length, 0);
  // One file, three different messages.
  const edit = (error: string): Turn => ({ calls: [{ name: 'Edit', file: '/w/a.ts', error }] });
  assert.equal(audit([edit('String to replace was not found'), edit('Found 3 matches of the string'), edit('File has been modified since read')]).deadEnds[0]!.attempts, 3);
});

test('turns: cache busts with cause and cost; compaction and small prefixes are not busts', () => {
  const warm: Turn = { read: 100_000, write: 1000, hour: true };
  const cold: Turn = { read: 0, write: 101_000, hour: true };
  const one = (second: Turn, first: Turn = warm) => audit([first, second]);
  const idle = one({ ...cold, after: 70 });
  assert.deepEqual([idle.cacheBusts.length, idle.idleGaps, idle.cacheBusts[0]!.turn, idle.cacheBusts[0]!.cause, idle.cacheBusts[0]!.lostTokens], [1, 1, 2, 'idle over 54 min', 101_000]);
  assert.equal(idle.cacheBusts[0]!.units, 101_000 * 39);
  assert.equal(one({ ...cold, after: 20 }).cacheBusts[0]!.cause, 'prefix changed', 'a one-hour cache survives 20 minutes');
  assert.equal(one({ ...cold, hour: false, after: 20 }, { ...warm, hour: false }).cacheBusts[0]!.cause, 'idle over 5 min');
  assert.equal(one({ ...cold, model: 'claude-other' }).cacheBusts[0]!.cause, 'model changed');
  assert.equal(one({ ...cold, after: 70 }, { ...warm, then: 'compact' }).cacheBusts.length, 0);
  assert.equal(one({ read: 0, write: 5000 }, { read: 4000, write: 100 }).cacheBusts.length, 0);
  assert.equal(one(warm).cacheBusts.length, 0);
  const kept = one({ ...warm, after: 70 });
  assert.deepEqual([kept.cacheBusts.length, kept.idleGaps], [0, 1], 'an idle gap that kept its cache costs nothing');
});

test('turns: context rot is measured against a fresh window, less the cost of loading one', () => {
  const start: Turn = { read: 0, write: 9998 };
  const big: Turn = { read: 300_000, write: 0 };
  const r = audit([start, ...Array.from({ length: 10 }, () => big)]).contextRot;
  const fresh = 10_000 + FRESH_WORKING_SET;
  assert.deepEqual(r, { threshold: 200_000, turns: 10, freshTokens: fresh, excessUnits: 10 * (300_000 - fresh), restartUnits: fresh * 25, netUnits: 10 * (300_000 - fresh) - fresh * 25 });
  assert.equal(audit([start, big]).contextRot.netUnits, 0, 'one turn does not pay for a restart');
  assert.equal(audit([start, { read: 150_000 }]).contextRot.turns, 0);
});

test('turns: report fits a phone, says it is a proxy, and never suggests a smaller model or effort', () => {
  const lines = parseJsonl<TranscriptLine>(readFileSync(new URL('../fixtures/overnight-3d-session.jsonl', import.meta.url), 'utf8'));
  const session = parseTranscript(lines);
  const r = analyzeTurns(session, cfg());
  const out = renderTurns(r);
  for (const l of out.split('\n')) assert.ok([...l].length <= 46, `too wide: ${l}`);
  for (const text of [out.replace(/\s+/g, ' '), renderTurnsMarkdown(r), turnsToJson(r)]) assert.match(text, /Proxy weights from public Opus 5\.6 API prices/);
  assert.ok(r.deadEnds.some((d) => d.attempts === 14 && d.label.includes('render.mjs')));
  assert.equal(r.turns, 113);

  const heavy = analyze(parseTranscript(transcript(Array.from({ length: 20 }, () => ({ out: 9000 })))), cfg());
  assert.ok(heavy.recommendations.some((x) => x.includes('Output is')));
  for (const x of [...heavy.recommendations, ...r.advice, out]) assert.doesNotMatch(x, /lower the effort|sonnet|haiku|cheaper model/i);
  assert.throws(() => analyzeTurns(parseJournal([]), cfg()), /needs a Claude Code transcript/);
  const other = audit([{ model: 'claude-elsewhere-1' }]);
  assert.deepEqual(other.otherModels, ['claude-elsewhere-1']);
  assert.match(renderTurns(other), /weighed as Opus\s5\.6/);
});
