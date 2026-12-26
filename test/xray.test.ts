import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ASSUMPTIONS, renderBench, runBatchScenario, runLoop, runScenarios, totalOf } from '../src/bench/bench.ts';
import { objMesh, overnightTranscript } from '../src/bench/fixtures.ts';
import type { TranscriptLine } from '../src/core/transcript.ts';
import { parseJsonl } from '../src/store/store.ts';
import { analyze, burnUnits, turnsHeld } from '../src/xray/analyze.ts';
import { loadSession, parseJournal, parseTranscript } from '../src/xray/model.ts';
import { renderMarkdown, renderText, toJson } from '../src/xray/render.ts';
import { cfg, project } from './helpers.ts';

/** `turns` requests; tool results of the given sizes arrive after the given turns. */
function transcript(turns: number, outputs: Record<number, { bytes: number; command: string }>, compactAfter = 0): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  for (let i = 1; i <= turns; i++) {
    const o = outputs[i];
    const usage = { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 };
    // Real transcripts split one message over several lines and repeat its usage.
    lines.push({ type: 'assistant', message: { id: `m${i}`, content: [{ type: 'text', text: 'ok' }], usage } });
    lines.push({ type: 'assistant', message: { id: `m${i}`, content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: o?.command ?? `true ${'abcdefghij'[i % 10]}` } }], usage } });
    lines.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'x'.repeat(o?.bytes ?? 0) }] } });
    if (i === compactAfter) lines.push({ type: 'system', subtype: 'compact_boundary' });
  }
  return lines;
}

test('compounding: a 50KB dump at turn 5 costs far more than at turn 90', () => {
  const r = analyze(parseTranscript(transcript(100, { 5: { bytes: 51_200, command: 'early' }, 90: { bytes: 51_200, command: 'late' } })), cfg());
  const early = r.burners.find((b) => b.label === 'early')!;
  const late = r.burners.find((b) => b.label === 'late')!;
  assert.equal(early.tokens, 12_800);
  assert.equal(early.impact, 12_800 * 95);
  assert.equal(late.impact, 12_800 * 10);
  // One write at 1.25x, then 94 and 9 reads at 0.05x.
  assert.ok(Math.abs(early.units - 12_800 * (1.25 + 94 * 0.05)) < 1e-6);
  assert.ok(Math.abs(late.units - 12_800 * (1.25 + 9 * 0.05)) < 1e-6);
});

test('compounding: compaction ends the cost, the last turn has none', () => {
  assert.equal(turnsHeld(5, { turns: 100, compactions: [40, 80] }), 35);
  assert.equal(turnsHeld(41, { turns: 100, compactions: [40, 80] }), 39);
  assert.equal(turnsHeld(100, { turns: 100, compactions: [] }), 0);
  assert.equal(burnUnits(1000, 0, cfg()), 0);
  const r = analyze(parseTranscript(transcript(100, { 5: { bytes: 40_000, command: 'early' } }, 40)), cfg());
  assert.equal(r.burners.find((b) => b.label === 'early')!.impact, 10_000 * 35);
  assert.equal(r.compactions, 1);
});

test('usage is counted once per API message', () => {
  const r = analyze(parseTranscript(transcript(10, {})), cfg());
  assert.equal(r.turns, 10);
  assert.deepEqual(r.usage, { input: 100, cacheRead: 10_000, cacheWrite: 500, output: 1000 });
  assert.ok(Math.abs(r.referenceCostUsd! - (100 * 4 + 500 * 5 + 10_000 * 0.2 + 1000 * 20) / 1e6) < 1e-12);
});

test('loops carry the cost of the turns they wasted, not just their output', () => {
  const lines = transcript(10, {});
  for (const l of lines) for (const b of (l.message?.content ?? []) as Record<string, any>[]) {
    const n = Number(/\d+/.exec(b['id'] ?? b['tool_use_id'] ?? '')?.[0]);
    if (n >= 4 && n <= 7 && b['type'] === 'tool_use') b['input'] = { command: 'make render' };
    if (n >= 4 && n <= 7 && b['type'] === 'tool_result') Object.assign(b, { is_error: true, content: 'Error: shader is broken in the same way' });
  }
  const loop = analyze(parseTranscript(lines), cfg()).loops.find((l) => l.kind === 'failure')!;
  assert.equal(loop.count, 4);
  assert.ok(Math.abs(loop.turnShare! - 0.3) < 1e-9, 'three repeats out of ten equal turns');
});

test('subagents are separate contexts', () => {
  const lines = transcript(20, { 2: { bytes: 8000, command: 'main-cmd' } });
  const side = transcript(4, { 1: { bytes: 8000, command: 'side-cmd' } }).map((l) => ({ ...l, isSidechain: true, agentId: 'a1' }));
  const r = analyze(parseTranscript([...lines, ...side.map((l) => (l.message?.id ? { ...l, message: { ...l.message, id: `s${l.message.id}` } } : l))]), cfg());
  assert.equal(r.subagents, 1);
  assert.equal(r.burners.find((b) => b.label === '[agent a1] side-cmd')!.impact, 2000 * 3);
});

test('overnight 3D fixture: categories, loops, recommendations, phone width', () => {
  const path = new URL('../fixtures/overnight-3d-session.jsonl', import.meta.url);
  const text = readFileSync(path, 'utf8');
  assert.deepEqual(parseJsonl(text), JSON.parse(JSON.stringify(overnightTranscript())), 'fixture is current: npm run fixture');
  const r = analyze(parseTranscript(parseJsonl<TranscriptLine>(text)), cfg());
  const cats = r.categories.map((c) => c.category);
  for (const c of ['bash_output', 'file_reads', '3d_assets_structured', 'retry_loops', 'compounding_rereads', 'assistant_output']) assert.ok(cats.includes(c as never), c);
  assert.ok(Math.abs(r.categories.reduce((a, c) => a + c.share, 0) - 1) < 1e-9);
  assert.ok(r.loops.some((l) => l.kind === 'failure' && l.count === 14 && l.label.includes('render.mjs')));
  assert.ok(r.loops.some((l) => l.kind === 'edit' && l.count === 4));
  assert.ok(r.loops.some((l) => l.kind === 'reread' && l.label.includes('scene/index.ts')));
  assert.equal(r.recommendations.length, 3);
  assert.equal(Math.round((r.end! - r.start!) / 3_600_000), 9);
  const out = renderText(r);
  for (const l of out.split('\n')) assert.ok([...l].length <= 48, `too wide: ${l}`);
  assert.ok(out.split('\n').length < 70);
  assert.ok(renderMarkdown(r).includes('| 3D/JSON assets |'));
  assert.equal(JSON.parse(toJson(r)).turns, r.turns);
});

test('journal: X-Ray works without a transcript and reports what folding saved', (t) => {
  const p = project(t);
  p.bash('cat hero.obj', objMesh());
  for (let i = 0; i < 9; i++) p.bash(`echo ${'abcdefghi'[i]}`, 'ok');
  p.send({ hook_event_name: 'Stop' });
  const r = analyze(parseJournal(p.store.events('sess-1')), cfg());
  assert.equal(r.source, 'journal');
  assert.equal(r.toolCalls, 10);
  assert.equal(r.categories[0]!.category, '3d_assets_structured');
  assert.equal(r.saved!.folds, 1);
  assert.ok(r.saved!.tokenTurns > 9 * 6000);
  assert.ok(renderText(r).includes('1 folds'));
  assert.equal(loadSession(p.store.sessions()[0]!.path, p.dir, p.store).source, 'journal');
});

test('bad inputs give a clear error or are skipped', (t) => {
  const p = project(t);
  assert.throws(() => loadSession(join(p.dir, 'nope.jsonl'), p.dir, p.store), /ENOENT/);
  const junk = join(p.dir, 'junk.jsonl');
  writeFileSync(junk, 'not json\n{"type":"summary"}\n');
  assert.throws(() => loadSession(junk, p.dir, p.store), /no assistant turns/);
  writeFileSync(junk, `garbage\n${transcript(3, {}).map((l) => JSON.stringify(l)).join('\n')}\n{"torn":`);
  assert.equal(loadSession(junk, p.dir, p.store).contexts[0]!.turns, 3);
});

test('bench: one batch against twelve turns, with the arithmetic stated', async () => {
  const b = await runBatchScenario();
  assert.deepEqual([b.steps, b.sequential.turns, b.batch.turns], [12, 12, 1]);
  assert.ok(b.sequential.outputTokens >= 12 * ASSUMPTIONS.highTurnOutputTokens);
  assert.equal(b.batch.outputUnits, b.batch.outputTokens * 100);
  assert.ok(b.batch.resultTokens > b.sequential.resultTokens * 0.7, 'the batch returns the same content, not less of it');
  assert.ok(totalOf(b.batch) < totalOf(b.sequential) * 0.3);
  assert.match(renderBench(runScenarios(cfg()), runLoop(), cfg(), b), /A model, not a measurement/);
});

test('bench: control is untouched, problems stay visible, loop alerts once', () => {
  const rows = runScenarios(cfg());
  const control = rows.at(-1)!;
  assert.deepEqual([control.folder, control.folded, control.native], ['pass-through', 2048, 2048]);
  for (const r of rows.slice(0, -1)) assert.ok(r.foldedSees && r.folded < r.native * 0.65, r.name);
  const loop = runLoop();
  assert.deepEqual([loop.calls, loop.alerts, loop.firedAt], [10, 1, 3]);
});
