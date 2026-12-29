import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { commandSignature, isTargetedSelection, showsSource } from '../src/core/text.ts';
import { onCurrentBranch, type TranscriptLine } from '../src/core/transcript.ts';
import { compactJsonIndent, diffLines, findBase, listChanges, recentBases, splitJson } from '../src/folders/repeat.ts';
import { HOOK_EVENTS, hookSettings, unwrapResult } from '../src/hooks/adapter.ts';
import { archiveId } from '../src/store/paths.ts';
import type { SessionEvent, ToolEvent } from '../src/store/store.ts';
import { allBytes, project } from './helpers.ts';

const POINTER = /^\[FoldLens (fl_[a-f0-9]{12})\] repeat: identical to the \w+ of `([^`]+)` above, (\d+) tool calls? back/;
const CHANGES = /^\[FoldLens (fl_[a-f0-9]{12})\] repeat: (?:(\d+) changed lines|only times differ)/;

/** A deterministic report of a scene, about 2KB. */
const report = (over: Record<number, string> = {}): string => Array.from({ length: 40 }, (_, i) => over[i] ?? `Panel.${String(i).padStart(3, '0')}  verts=${i * 8 + 8}  dims=(0.18, 0.18, ${i}.5)`).join('\n');
const shell = (p: ReturnType<typeof project>, tool: string, command: string, stdout: string, extra: object = {}): any =>
  p.send({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: { command }, tool_response: { stdout, stderr: '', interrupted: false, isImage: false }, ...extra });
const mcp = (p: ReturnType<typeof project>, res: unknown, tool = 'mcp__blender__execute_blender_code', extra: object = {}): any =>
  p.send({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: { code: 'x' }, tool_response: res, ...extra });
const out = (r: any): string => r?.updatedToolOutput?.stdout ?? '';

test('repeat: an identical result becomes a pointer, with the full text on disk', (t) => {
  const p = project(t);
  assert.equal(p.bash('python hero.py', report()), null);
  p.bash('ls', 'a\nb');
  const text = out(p.bash('python hero.py', report()));
  const [, id, signature, back] = POINTER.exec(text)!;
  assert.deepEqual([signature, back], ['python hero.py', '2']);
  assert.equal(p.store.getArchive(id!), report());
  assert.match(text, /unchanged, last line: Panel\.039/);
  // The same bytes from another command are the same bytes.
  assert.match(out(p.bash('python hero.py --verbose', report())), POINTER);
});

test('repeat: only changed lines come back, and the rest can be rebuilt from them', (t) => {
  const p = project(t);
  p.bash('python hero.py', report());
  const next = report({ 7: 'Panel.007  verts=64  dims=(9.99, 0.18, 7.5)', 39: 'ERROR: bevel failed' });
  const text = out(p.bash('python hero.py', next));
  assert.equal(CHANGES.exec(text)?.[2], '4');
  assert.match(text, /\n- Panel\.007 .*0\.18, 0\.18, 7\.5\)\n\+ Panel\.007 .*9\.99/);
  assert.match(text, /\n\+ ERROR: bevel failed/);
  assert.match(text, /the other 38 lines are the same/);
  // Against the last full output, never against a list of changes.
  const third = out(p.bash('python hero.py', report({ 7: 'Panel.007  other' })));
  assert.match(third, /2 tool calls back/);
  assert.match(third, /\n- Panel\.007 .*0\.18, 0\.18, 7\.5\)\n\+ Panel\.007 {2}other/);
  // Shown as changes before: the pointer says "result", and what it was compared with is still there.
  assert.match(out(p.bash('python hero.py', next)), /identical to the result of/);
});

test('repeat: a list of changes that is long, or lines that are huge, go through in full', (t) => {
  const p = project(t);
  p.bash('a', report());
  assert.equal(p.bash('a', report(Object.fromEntries(Array.from({ length: 25 }, (_, i) => [i, `new ${i} ${'x'.repeat(40)}`])))), null);
  p.bash('b', `${'x'.repeat(3000)}1\n${report()}`);
  assert.equal(p.bash('b', `${'x'.repeat(3000)}2\n${report()}`), null);
  p.bash('small', 'x'.repeat(900));
  assert.equal(p.bash('small', 'x'.repeat(900)), null);
});

test('repeat: problems that remain stay visible, and times are not changes', (t) => {
  const p = project(t);
  const log = (s: number, error = 'ERROR: texture hull.exr not found'): string => Array.from({ length: 40 }, (_, i) => `12:00:${s + (i % 10)} | INFO: exported primitive number ${i % 3}`).join('\n') + `\n${error}\ndone in 0.${s} s`;
  p.bash('export', log(10));
  const text = out(p.bash('export', log(30)));
  assert.match(text, /only times differ from the last output/);
  assert.match(text, /\+ done in 0\.30 s/);
  assert.match(text, /unchanged, 1 error-like line: ERROR: texture hull\.exr not found/);
  assert.match(out(p.bash('export', log(30, 'ERROR: texture wing.exr not found'))), /\+ ERROR: texture wing\.exr not found/);
});

test('repeat: compaction, idle time, other agents and rewinds end what counts as "above"', (t) => {
  const p = project(t);
  p.bash('a', report());
  p.send({ hook_event_name: 'SessionStart', source: 'compact' });
  assert.equal(p.bash('a', report()), null, 'after a compaction');
  assert.equal(p.bash('a', report(), { agent_id: 'agent-1' }), null, 'a subagent has not seen it');
  assert.match(out(p.bash('a', report(), { agent_id: 'agent-1' })), POINTER);
  assert.equal(p.bash('a', report(), { session_id: 'sess-2' }), null, 'another session');

  const at = (min: number, over: Partial<ToolEvent> = {}): SessionEvent => ({ e: 'tool', t: min * 60_000, n: 'Bash', s: 'a', ok: true, raw: 1, nat: 1, out: 1, v: 'v', src: 'fl_1', ...over });
  const find = (events: SessionEvent[], id = 'fl_1', window = 60) => findBase(events, { signature: 'a', id, t: 100 * 60_000 }, window);
  assert.ok(find([at(60)]).same);
  assert.deepEqual(find([at(40)]), {}, 'the cache may have expired and old results been cleared');
  assert.deepEqual(find([at(99), at(99, { s: 'b', src: 'fl_2' })], 'fl_1', 1), {}, 'outside the window');
  const changes = at(98, { src: 'fl_3' });
  delete (changes as ToolEvent).v;
  assert.equal(find([at(97), changes], 'fl_3').same?.back, 1);
  assert.deepEqual(find([changes], 'fl_3'), {}, 'changes without what they were changes to');
});

test('repeat: a rewound conversation gets the full text again', (t) => {
  const line = (uuid: string, parentUuid: string | null, use?: string, message = uuid): TranscriptLine => ({ type: use ? 'assistant' : 'user', uuid, parentUuid, message: { id: use ? message : undefined, content: use ? [{ type: 'tool_use', id: use }] : 'x' } }) as TranscriptLine;
  const base = [line('u1', null), line('a1', 'u1', 't1'), line('r1', 'a1'), line('a2', 'r1', 't2')];
  assert.equal(onCurrentBranch(base, 't1'), true);
  assert.equal(onCurrentBranch([...base, line('u2', 'u1')], 't1'), false);
  assert.equal(onCurrentBranch(base, 'unknown'), true);
  assert.equal(onCurrentBranch([], 't1'), true);
  assert.equal(onCurrentBranch(base.slice(2), 't1'), true, 'the start of the file was not read');
  const parallel = [line('u1', null), line('a1', 'u1', 't1', 'm'), line('a2', 'a1', 't2', 'm'), line('r2', 'a2'), line('r1', 'a1'), line('a3', 'r1', 't3')];
  assert.equal(onCurrentBranch(parallel, 't2'), true, 'one message, several calls');

  const p = project(t);
  const transcript_path = join(p.dir, 't.jsonl');
  const write = (l: TranscriptLine[]): void => writeFileSync(transcript_path, l.map((x) => `${JSON.stringify(x)}\n`).join(''));
  write(base);
  assert.equal(p.bash('a', report(), { transcript_path, tool_use_id: 't1' }), null);
  assert.match(out(p.bash('a', report(), { transcript_path, tool_use_id: 't2' })), POINTER);
  write([...base, line('u2', 'u1')]);
  assert.equal(p.bash('a', report(), { transcript_path, tool_use_id: 't3' }), null);
});

test('repeat: asking for the full text shows it in full next time, and three times ends it', (t) => {
  const p = project(t);
  p.bash('a', report());
  for (let i = 0; i < 3; i++) {
    const id = POINTER.exec(out(p.bash('a', report())))![1]!;
    p.store.appendGuard({ e: 'expand', t: Date.now(), id, s: 'repeat a' });
    if (i < 2) assert.equal(p.bash('a', report()), null, `after recall ${i + 1}`);
  }
  for (let i = 0; i < 3; i++) assert.equal(p.bash('a', report()), null);
});

test('repeat: source code, diffs, failures, explicit ranges and secrets are left alone', (t) => {
  const p = project(t);
  const code = Array.from({ length: 80 }, (_, i) => `export const part${i} = (x: number) => x * ${i};`).join('\n');
  for (const c of ['cat src/a.ts', 'sed -n 1,80p src/a.ts', 'git show HEAD:src/a.ts']) for (let i = 0; i < 2; i++) assert.equal(p.bash(c, code), null, c);
  for (const c of ['Get-Content src\\a.ts', 'gc -Raw "src\\a.ts"', '(Get-Content src/a.ts)[0..40]', '[IO.File]::ReadAllText("src\\a.ts")', 'Get-Content -Path src/a.ts,src/b.ts']) for (let i = 0; i < 2; i++) assert.equal(shell(p, 'PowerShell', c, code), null, c);
  for (let i = 0; i < 2; i++) assert.equal(p.read('/w/a.ts', code), null);
  for (let i = 0; i < 2; i++) assert.equal(p.read('/w/big.json', report(), { offset: 1, limit: 40 }), null);
  for (let i = 0; i < 2; i++) assert.equal(p.fail('npm run x', `Exit code 1\n${report()}`)?.updatedToolOutput, undefined);

  // A change inside a diff cannot be shown as a diff.
  const diff = (n: number): string => `diff --git a/x b/x\n${report({ 3: `+line ${n}` })}`;
  p.bash('git diff', diff(1));
  assert.equal(p.bash('git diff', diff(2)), null);
  assert.match(out(p.bash('git diff', diff(2))), POINTER);

  const key = `ghp_${'a1B2'.repeat(9)}`;
  p.bash('env', `${report()}\nTOKEN=${key}`);
  assert.equal(p.bash('env', `${report()}\nTOKEN=${key}`), null, 'a changed key would go unnoticed');
  assert.ok(!allBytes(p.store.dir).includes(key));
});

test('repeat: folded outputs are compared in full', (t) => {
  const p = project(t);
  const log = (n: number, warn = ''): string => Array.from({ length: 900 }, (_, i) => (i === 400 && warn ? warn : `step ${i} of the export: item ${i * 3} written, batch ${n}`.replace(/, batch.*/, i === 899 ? `, batch ${n}` : ''))).join('\n');
  assert.match(out(p.bash('node export.js', log(1))), /^\[FoldLens fl_\w+\] (?!repeat)/);
  const text = out(p.bash('node export.js', log(1, 'step 400 skipped: no uv map')));
  assert.match(text, /against the last output \(folded, fl_\w+\)/);
  assert.match(text, /@@ line 401\n- step 400 of the export: item 1200 written\n\+ step 400 skipped: no uv map/);
  assert.equal(p.store.getArchive(CHANGES.exec(text)![1]!), log(1, 'step 400 skipped: no uv map'));
});

test('repeat: fail-open without a store, and off with repeatWindow 0', (t) => {
  const p = project(t);
  p.bash('a', report());
  rmSync(join(p.store.dir, 'views'), { recursive: true });
  assert.equal(p.bash('a', report({ 3: 'other' })), null, 'the earlier text is gone, so nothing can be compared');
  writeFileSync(join(p.dir, 'foldlens.config.json'), '{"repeatWindow":0}');
  p.bash('b', report());
  assert.equal(p.bash('b', report()), null);
});

test('diffLines: any edit script rebuilds the new text from the old one', () => {
  let seed = 7;
  const rnd = (n: number): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let round = 0; round < 400; round++) {
    const a = Array.from({ length: rnd(14) }, () => 'abcd'[rnd(4)]!);
    const b = Array.from({ length: rnd(14) }, () => 'abcd'[rnd(4)]!);
    const edits = diffLines(a, b)!;
    assert.deepEqual(edits.filter((e) => e[2] !== '+').map((e) => a[e[0]]), a);
    assert.deepEqual(edits.filter((e) => e[2] !== '-').map((e) => b[e[1]]), b);
    for (const [i, j, op] of edits) if (op === '=') assert.equal(a[i], b[j]);
  }
  assert.equal(diffLines(Array(300).fill('a'), Array(300).fill('b')), null);
});

test('splitJson: one item per line, nothing but space added, numbers as written', () => {
  const o = { name: 'Hull "x" {,}', big: '12345678901234567890', list: Array.from({ length: 60 }, (_, i) => ({ i, v: `${i},[` })) };
  const text = `Code executed successfully: ${JSON.stringify(o).replace('"12345678901234567890"', '12345678901234567890')}`;
  const split = splitJson(text);
  assert.ok(split.split('\n').length > 180);
  assert.ok(split.includes('12345678901234567890'));
  assert.equal(split.replace(/\n */g, ''), text);
  assert.equal(splitJson('{"a":1}'), '{"a":1}');
});

test('MCP: text inside {"result": …} is unwrapped, and a changed value in one long line is found', (t) => {
  const p = project(t);
  const dump = (r: number): string => `Code executed successfully: ${JSON.stringify({ objects: Array.from({ length: 40 }, (_, i) => ({ name: `Panel.${i}`, roughness: i === 9 ? r : 0.4, verts: [i, 8] })) })}`;
  const wrap = (s: string): string => JSON.stringify({ result: s });
  assert.equal(unwrapResult(wrap('a\n"b"')), 'a\n"b"');
  for (const s of ['{"result":"a","x":1}', '{"result":1}', '{"result":"a"', 'plain']) assert.equal(unwrapResult(s), null, s);

  assert.equal(mcp(p, wrap(dump(0.4))).updatedToolOutput, dump(0.4), 'all of it, without the escapes');
  const text: string = mcp(p, wrap(dump(0.22))).updatedToolOutput;
  assert.match(text, /@@ line \d+ in .*"name":"Panel\.9"\n- +"roughness":0\.4,\n\+ +"roughness":0\.22,/);
  assert.equal(p.store.getArchive(CHANGES.exec(text)![1]!), dump(0.22));
  assert.equal(mcp(p, wrap('short')), null);
});

test('MCP: an answer that was asked for is not cut to a stub', (t) => {
  const p = project(t);
  const dump = `Code executed successfully: ${JSON.stringify(Array.from({ length: 110 }, (_, i) => ({ name: `Panel.${i}`, dims: [i, 1, 2] })), null, 2)}`;
  assert.ok(dump.length > 7000);
  const compact = mcp(p, JSON.stringify({ result: dump })).updatedToolOutput;
  assert.equal(compact, compactJsonIndent(dump));
  assert.deepEqual(JSON.parse(compact.slice('Code executed successfully: '.length)), JSON.parse(dump.slice('Code executed successfully: '.length)));
  assert.equal(p.store.getArchive(archiveId(dump)), dump);
  const shellDump = dump.replace('Code executed successfully: ', 'Read blend: hero.blend\n');
  const repeated = out(p.bash('python inspect.py', shellDump));
  assert.match(repeated, /repeat:.*changed lines/);
  assert.equal(p.store.getArchive(archiveId(shellDump)), shellDump);
  assert.equal(p.bash('python inspect.py', shellDump, { session_id: 'isolated' }), null, 'first shell report is not cut to a stub');
});

test('MCP: text next to a picture is shortened, the picture stays', (t) => {
  const p = project(t);
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  const res = [{ type: 'text', text: 'Viewport' }, image, { type: 'text', text: report() }];
  assert.equal(mcp(p, res), null);
  const again = mcp(p, res).updatedToolOutput;
  assert.deepEqual(again.slice(0, 2), res.slice(0, 2));
  assert.match(again[2].text, POINTER);
  assert.equal(mcp(p, [image]), null);
});

test('MCP: a failure reported as an ordinary result counts for the loop breaker', (t) => {
  const p = project(t);
  const notes = Array.from({ length: 5 }, () => mcp(p, JSON.stringify({ result: 'Error executing code: key "HullPain" not found' }))?.additionalContext).filter(Boolean);
  assert.equal(notes.length, 1);
});

test('PowerShell: hooked, folded and compared like Bash', (t) => {
  const plugin = JSON.parse(readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8')).hooks;
  for (const { event, matcher } of HOOK_EVENTS) assert.equal(plugin[event][0].matcher, matcher, `${event}: plugin and drop-in agree`);
  for (const e of ['PostToolUse', 'PostToolUseFailure']) assert.match('PowerShell', new RegExp(`^(?:${(hookSettings('x')[e] as any)[0].matcher})$`));

  const p = project(t);
  const mesh = Array.from({ length: 900 }, (_, i) => `v ${i}.5 0.25 ${i % 7}.0`).join('\r\n');
  assert.match(shell(p, 'PowerShell', 'Get-Content hero.obj', mesh).updatedToolOutput.stdout, /geometry-asset/);
  assert.equal(shell(p, 'PowerShell', '& python hero.py build', report()), null);
  assert.match(out(shell(p, 'PowerShell', '$env:CI = "1"; python hero.py build *>&1 | Out-String', report({ 3: 'x' }))), CHANGES);
  let notes = 0;
  for (let i = 0; i < 4; i++) if (p.send({ hook_event_name: 'PostToolUseFailure', tool_name: 'PowerShell', tool_input: { command: 'npm test' }, error: 'Exit code 1\nTypeError: x' })?.additionalContext) notes++;
  assert.equal(notes, 1);
});

test('PowerShell: signatures and selections', () => {
  for (const c of ['npm test', '& npm test', 'Set-Location C:\\repo; npm test', "cd 'C:\\my repo'; npm test 2>&1", '$env:CI = "1"; npm test | Select-Object -Last 40', 'npm test *>&1 | Out-String -Width 200']) assert.equal(commandSignature(c), 'npm test', c);
  for (const c of ['Select-String -Path a.log ERROR', 'npm test | sls fail', 'Get-Content a.log -Tail 20', 'dir | Select-Object -First 5', 'type a.log | findstr ERR']) assert.equal(isTargetedSelection(c), true, c);
  for (const c of ['npm test', 'Get-Content a.log', 'selectall.exe']) assert.equal(isTargetedSelection(c), false, c);
  assert.equal(showsSource('Get-Content a.log'), false);
});

test('a worktree of its own: no advice to use fl_exec, which runs in the main checkout', (t) => {
  const p = project(t);
  const cwd = join(p.dir, '.claude', 'worktrees', 'x');
  mkdirSync(cwd, { recursive: true });
  const error = `Exit code 1\nboom\n... [5000 characters truncated] ...\nend`;
  const fail = (extra: object) => p.send({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'npm test' }, error, ...extra });
  assert.equal(fail({ cwd, session_id: 'a' }), null);
  assert.match(fail({ session_id: 'b' }).additionalContext, /fl_exec/);
});

test('a recorded Blender session: every new line stays readable and at least 80% of bytes are saved', (t: TestContext) => {
  const p = project(t);
  const { calls } = JSON.parse(readFileSync(new URL('../fixtures/blender-session.json', import.meta.url), 'utf8')) as { calls: { tool: string; input: any; text: string; structured?: boolean }[] };
  const seen = new Set<string>();
  let native = 0;
  let shown = 0;
  for (const c of calls) {
    const res = c.structured ? JSON.stringify({ result: c.text }) : c.text;
    const r = c.tool === 'shell' ? shell(p, 'PowerShell', c.input.command, c.text) : mcp(p, res, c.tool);
    const u = r?.updatedToolOutput;
    const text: string = u === undefined ? (c.structured ? c.text : res) : (u.stdout ?? u);
    native += Buffer.byteLength(res);
    shown += (u === undefined ? Buffer.byteLength(res) : Buffer.byteLength(text)) + Buffer.byteLength(r?.additionalContext ?? '');
    if (text.startsWith('[FoldLens')) {
      const id = /repeat: /.test(text) ? /fl_[a-f0-9]{12}/.exec(text)![0] : assert.fail(text.slice(0, 200));
      assert.equal(p.store.getArchive(id), c.text);
      const additions = text.split('\n').filter((l) => l.startsWith('+ ')).map((l) => l.slice(2).trim());
      const timely = (l: string): boolean => !/\d:\d\d|\d s$/.test(l);
      for (const l of c.text.split('\n').filter(timely).map((l) => l.trim()).filter(Boolean)) assert.ok(seen.has(l) || additions.includes(l), l);
      for (const l of additions) seen.add(l);
    } else {
      for (const l of text.split('\n')) seen.add(l.trim());
    }
  }
  assert.ok(shown <= native * 0.20, `${shown} of ${native}`);
});

test('compact delta coordinates can reconstruct a changed report, including insertions and deletions', () => {
  const before = Array.from({ length: 50 }, (_, i) => `Row ${i}: ${'x'.repeat(100)}`).join('\n');
  const a = before.split('\n');
  const b = [...a]; b.splice(3, 2, 'replacement'); b.splice(20, 0, 'inserted'); b.splice(38, 1);
  const after = b.join('\n');
  const event: ToolEvent = { e: 'tool', t: 0, n: 'mcp__tests__report', s: 'report', ok: true, raw: before.length, nat: before.length, out: before.length, v: 'v', src: 'fl_1' };
  const delta = listChanges({ now: { text: after, id: 'fl_2', size: after.length, folded: false }, base: { event, back: 1 }, recall: 'read fl_2', compact: true }, before, after)!;
  const result = [...a];
  const hunks: { at: number; remove: number; add: string[] }[] = [];
  for (const line of delta.split('\n')) {
    const h = /^@@ old (\d+), remove (\d+); new (\d+)$/.exec(line);
    if (h) hunks.push({ at: Number(h[1]) - 1, remove: Number(h[2]), add: [] });
    else if (line.startsWith('+ ')) hunks.at(-1)!.add.push(line.slice(2));
  }
  for (const h of hunks.reverse()) result.splice(h.at, h.remove, ...h.add);
  assert.deepEqual(result, b);
});
test('MCP deltas use the closest visible report, but do not cross compaction or another session', (t) => {
  const p = project(t);
  const wrap = (s: string) => JSON.stringify({result:s});
  const a = report(), b = report({ 5: 'replacement B' }), c = report({ 5: 'replacement B', 6: 'replacement C' });
  mcp(p, wrap(a));
  const second = mcp(p, wrap(b)).updatedToolOutput;
  assert.match(second, /repeat:/);
  mcp(p, wrap('different body '.repeat(200)));
  const third = mcp(p, wrap(c)).updatedToolOutput;
  assert.match(third, /repeat:/);
  assert.match(third, /replacement C/);
  assert.doesNotMatch(third, /replacement B/);
  p.send({ hook_event_name: 'SessionStart', source: 'compact' });
  const after = mcp(p, wrap(c));
  assert.doesNotMatch(after?.updatedToolOutput ?? c, /\[FoldLens/);
  const other = mcp(p, wrap(c), 'mcp__blender__execute_blender_code', {session_id:'sess-2'});
  assert.doesNotMatch(other?.updatedToolOutput ?? c, /\[FoldLens/);
});


test('a reconstructible delta is not eligible once its root leaves the context or branch', () => {
  const event = (rid: string, t: number, over: Partial<ToolEvent>): ToolEvent => ({
    e: 'tool', t, n: 'mcp__test__report', s: 'report', ok: true, raw: 100, nat: 100, out: 50, rid, ...over,
  });
  const root = event('root', 100, { v: 'view0', src: 'fl_0' });
  const delta = event('delta', 200, { rv: 'view1', parent: 'root', src: 'fl_1' });
  const chain = event('chain', 300, { rv: 'view2', parent: 'delta', src: 'fl_2' });
  const all = [root, delta, chain];
  assert.deepEqual(recentBases(all, {t: 400}, 3, () => true, true).map((b) => b.event.rid), ['chain', 'delta', 'root']);
  assert.deepEqual(recentBases(all, {t: 400}, 2, () => true, true), []);
  assert.deepEqual(recentBases(all, {t: 400}, 3, (e) => e.rid !== 'root', true), []);
  assert.deepEqual(recentBases([root, {...delta, ag: 'other'}, chain], {t: 400}, 3, () => true, true).map((b) => b.event.rid), ['root']);
});

test('JSON indentation compaction preserves lexical numbers and quoted spaces', () => {
  const raw = 'Code executed successfully: {\n  "large": 123456789012345678901,\n  "str": "  a   b  " ,\n  "fraction": -0.0005000\n}';
  const expected = raw.replace(/^ +/gm, '');
  assert.equal(compactJsonIndent(raw), expected);
  assert.equal(compactJsonIndent('prefix {\n  not JSON\n}'), 'prefix {\n  not JSON\n}');
});


test('short wrapped MCP errors may use exact pointers, but a changed error is never hidden', (t) => {
  const p = project(t);
  const text = 'Error executing code: missing material; ' + 'traceback line with details. '.repeat(20);
  const wrap = (s: string) => JSON.stringify({result:s});
  mcp(p, wrap(text));
  const same = mcp(p, wrap(text)).updatedToolOutput;
  assert.match(same, /repeat: identical/);
  assert.match(same, /Error executing code: missing material/);
  assert.equal(p.store.getArchive(archiveId(text)), text);
  const revised = text.replace('missing material', 'missing mesh');
  const r = mcp(p, wrap(revised))?.updatedToolOutput;
  assert.ok(r === undefined || r === revised, 'no approximate delta below general repeat minimum');
  const cfg = join(p.dir, 'foldlens.config.json');
  writeFileSync(cfg, '{"repeatExactMcpMinBytes":0}');
  const disabled = mcp(p, wrap(text))?.updatedToolOutput;
  assert.ok(disabled === undefined || disabled === text);
});

test('identical pointers remain anchored to real output across a long loop', (t) => {
  const p = project(t);
  const raw = report();
  p.bash('same report', raw);
  for (let i = 0; i < 25; i++) {
    const output = out(p.bash('same report', raw));
    assert.match(output, POINTER, 'no pointer-to-pointer depth reset');
    assert.match(output, /identical to the output/);
  }
  const evs = p.store.events('sess-1').filter((e) => e.e === 'tool');
  assert.equal(evs.filter((e) => e.v).length, 1);
  assert.equal(evs.filter((e) => e.rv).length, 0, 'identical pointers are not new bases');
});

test('a recall grace is reserved for the next actual repeat, not a different result', (t) => {
  const p = project(t);
  const a = report();
  const b = Array.from({length: 50}, (_, i) => `Completely different data ${i} ${'q'.repeat(30)}`).join('\n');
  p.bash('mixed report', a);
  const id = POINTER.exec(out(p.bash('mixed report', a)))![1]!;
  p.store.appendGuard({e:'expand', t: Date.now(), id, s:'repeat mixed report'});
  assert.equal(p.bash('mixed report', b), null);
  assert.equal(p.bash('mixed report', a), null, 'grace must not be consumed by unrelated report');
  assert.match(out(p.bash('mixed report', a)), POINTER);
});

test('scene data retains changed timing values, rather than treating them as log noise', (t) => {
  const p = project(t);
  const payload = (n: string) => JSON.stringify({result: report() + '\nAnimation clip duration: ' + n + ' seconds'});
  mcp(p, payload('0.75'));
  const changed = mcp(p, payload('1.25')).updatedToolOutput;
  assert.match(changed, /\+ Animation clip duration: 1\.25 seconds/);
  assert.doesNotMatch(changed, /only times differ/);
});

test('unverified transcript anchors are not reused', (t) => {
  const p = project(t);
  const transcript_path = join(p.dir, 'unknown-anchor.jsonl');
  writeFileSync(transcript_path, '');
  const reportText = report();
  assert.equal(p.bash('a', reportText, {transcript_path, tool_use_id:'old'}), null);
  assert.equal(p.bash('a', reportText, {transcript_path, tool_use_id:'new'}), null);
});

test('a formerly folded report cannot stand in for a later full view', (t) => {
  const p = project(t);
  const raw = JSON.stringify(Array.from({length:300}, (_,i) => ({id:i,name:`asset-${i}`,material:'metal',components:[i,2,3,4,5]})), null, 2);
  const wrap = (s: string) => JSON.stringify({result:s});
  const first = mcp(p, wrap(raw));
  assert.match(first.updatedToolOutput, /^\[FoldLens /, 'first output was a lossy general fold');
  writeFileSync(join(p.dir, 'foldlens.config.json'), '{"thresholdBytes":100000}');
  const second = mcp(p, wrap(raw))?.updatedToolOutput;
  assert.ok(!second || !/repeat: identical/.test(second), 'must not refer to the prior lossy summary as the full report');
});
