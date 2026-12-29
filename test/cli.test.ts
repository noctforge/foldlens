/** Runs the built bundle, alone in a temp dir: what a bare cloud container would see. */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { before, test, type TestContext } from 'node:test';
import { failingOutput, objMesh, testRun } from '../src/bench/fixtures.ts';
import { CLAUDE_MD_SNIPPET, HIGH_MODE_SNIPPET, mergeClaudeMd, mergeHighMode, mergeSettings, PROBE_AGENT, PROBE_FILE } from '../src/cli/init-cloud.ts';
import { TOOLS } from '../src/mcp/server.ts';
import { BASH, linkDir, tempDir } from './helpers.ts';

const DIST = fileURLToPath(new URL('../dist/foldlens.mjs', import.meta.url));
before(() => assert.ok(existsSync(DIST), 'run "npm run build" before "npm test"'));

function sandbox(t: TestContext, extraEnv: Record<string, string> = {}) {
  const dir = tempDir(t);
  const bundle = join(dir, 'foldlens.mjs');
  copyFileSync(DIST, bundle);
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  // A minimal environment: no NODE_PATH, no inherited FoldLens or Claude settings.
  const env: Record<string, string> = { PATH: process.env['PATH'] ?? '', HOME: dir, USERPROFILE: dir, CLAUDE_PROJECT_DIR: repo, ...extraEnv };
  const run = (args: string[], input = '', file = bundle) => spawnSync(process.execPath, [file, ...args], { cwd: repo, env, input, encoding: 'utf8' });
  return { dir, repo, env, bundle, run };
}
const bashEvent = (repo: string, stdout: string, command = 'cat hero.obj'): string =>
  JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's1', cwd: repo, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout, stderr: '', interrupted: false, isImage: false } });

test('bundle imports only node: built-ins', () => {
  const src = readFileSync(DIST, 'utf8');
  const specs = [...src.matchAll(/(?:^import .*? from |^import |import\()\s*["']([^"']+)["']/gm)].map((m) => m[1]!);
  assert.ok(specs.length > 5);
  for (const s of specs) assert.match(s, /^node:/);
  assert.doesNotMatch(src, /fetch\(|node:https?|node:net|node:dgram|WebSocket/, 'no network code: zero telemetry');
});

test('init-cloud: dry run writes nothing; real run installs a working zero-dependency hook', (t) => {
  const s = sandbox(t, { CLAUDE_CODE_REMOTE: 'true' });
  const dry = s.run(['init-cloud', '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Dry run, nothing written/);
  assert.equal(existsSync(join(s.repo, '.claude')), false);

  mkdirSync(join(s.repo, '.claude'));
  const mine = { permissions: { deny: ['Read(.env)'] }, hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'npx prettier' }] }], Notification: [{ hooks: [] }] } };
  writeFileSync(join(s.repo, '.claude/settings.json'), JSON.stringify(mine));
  writeFileSync(join(s.repo, '.gitignore'), 'node_modules');
  assert.equal(s.run(['init-cloud']).status, 0);
  const settings = JSON.parse(readFileSync(join(s.repo, '.claude/settings.json'), 'utf8'));
  assert.deepEqual(settings.permissions, mine.permissions);
  assert.deepEqual(settings.hooks.Notification, mine.hooks.Notification);
  assert.deepEqual(settings.hooks.PostToolUse[0], mine.hooks.PostToolUse[0]);
  const hook = settings.hooks.PostToolUse[1].hooks[0];
  assert.deepEqual([hook.command, hook.args], ['node', ['${CLAUDE_PROJECT_DIR}/.claude/hooks/foldlens/foldlens.mjs', 'hook']]);
  assert.equal(readFileSync(join(s.repo, '.gitignore'), 'utf8'), 'node_modules\n.foldlens/\n');

  const first = readFileSync(join(s.repo, '.claude/settings.json'), 'utf8');
  assert.match(s.run(['init-cloud']).stdout, /keep {3}\.claude\/settings\.json/);
  assert.equal(readFileSync(join(s.repo, '.claude/settings.json'), 'utf8'), first, 'idempotent');

  // Exactly what the committed settings tell Claude Code to run.
  const installed = hook.args[0].replace('${CLAUDE_PROJECT_DIR}', s.repo);
  const r = s.run(['hook'], bashEvent(s.repo, objMesh()), installed);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  const text = JSON.parse(r.stdout).hookSpecificOutput.updatedToolOutput.stdout as string;
  assert.match(text, /node \.claude\/hooks\/foldlens\/foldlens\.mjs read fl_[a-f0-9]{12}/);
  assert.ok(existsSync(join(s.repo, '.foldlens/archive')));

  // The recall command printed in the fold works as written, with and without SQLite.
  const id = /fl_[a-f0-9]{12}/.exec(text)![0];
  assert.match(s.run(['read', id, '--lines', '620-620'], '', installed).stdout, /v nan 0\.500 0\.250/);
  assert.match(s.run(['search', 'HullPaint'], '', installed).stdout, new RegExp(id));
  s.env['FOLDLENS_NO_SQLITE'] = '1';
  assert.match(s.run(['search', 'HullPaint'], '', installed).stdout, new RegExp(id));
  assert.match(s.run(['xray', join(s.repo, '.foldlens/sessions/s1.jsonl')], '', installed).stdout, /FoldLens X-Ray/);
  const doctor = s.run(['doctor'], '', installed);
  assert.equal(doctor.status, 0, doctor.stdout);
  assert.match(doctor.stdout, /Cloud drop-in: installed/);

  // The plugin copy stands down where the drop-in is installed, so nothing runs twice.
  assert.equal(s.run(['hook'], bashEvent(s.repo, objMesh())).stdout, '');
});

test('drop-in: a recall hint works from a subfolder and from a worktree, where no project folder is set', (t) => {
  const s = sandbox(t, { CLAUDE_CODE_REMOTE: 'true' });
  assert.equal(s.run(['init-cloud']).status, 0);
  const dropIn = join(s.repo, '.claude/hooks/foldlens/foldlens.mjs');
  const { CLAUDE_PROJECT_DIR: _, ...env } = s.env;
  for (const sub of ['src', '.claude/worktrees/x']) {
    const cwd = join(s.repo, sub);
    mkdirSync(cwd, { recursive: true });
    const hook = spawnSync(process.execPath, [dropIn, 'hook'], { cwd, env: s.env, input: bashEvent(cwd, objMesh()), encoding: 'utf8' });
    const hint = /Full text: node '?([^\s']+)'? read (fl_[a-f0-9]{12})(?:\s|$)/.exec(JSON.parse(hook.stdout).hookSpecificOutput.updatedToolOutput.stdout)!;
    const r = spawnSync(process.execPath, [hint[1]!, 'read', hint[2]!, '--lines', '1-3'], { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(objMesh().split('\n')[1]!), sub);
  }
});

test('init-cloud --claude-md: opt-in, keeps existing text, idempotent, and the command works', (t) => {
  const s = sandbox(t);
  const file = join(s.repo, 'CLAUDE.md');
  const mine = '# My project\n\nPrices are in $& and $1.';
  writeFileSync(file, mine);
  const hint = s.run(['init-cloud']);
  assert.match(hint.stdout, /run again with --claude-md/);
  assert.equal(readFileSync(file, 'utf8'), mine, 'untouched without the flag');
  assert.match(s.run(['init-cloud', '--claude-md', '--dry-run']).stdout, /merge {2}CLAUDE\.md/);
  assert.equal(readFileSync(file, 'utf8'), mine, 'untouched by a dry run');

  assert.match(s.run(['init-cloud', '--claude-md']).stdout, /git add \.claude \.gitignore CLAUDE\.md/);
  const once = readFileSync(file, 'utf8');
  assert.equal(once, `${mine}\n\n${CLAUDE_MD_SNIPPET}\n`);
  assert.match(s.run(['init-cloud', '--claude-md']).stdout, /keep {3}CLAUDE\.md/);
  assert.equal(readFileSync(file, 'utf8'), once);
  assert.equal(mergeClaudeMd(once.replace('Noisy commands', 'Old title')), once, 'an older block is refreshed in place');
  assert.throws(() => mergeClaudeMd('<!-- foldlens:start -->\nno end'), /damaged/);

  // Run the command exactly as the snippet spells it, with a harmless program.
  const line = /^ {4}node (\S+) exec -- npm test$/m.exec(once)!;
  assert.match(s.run(['exec', '--', process.execPath, '-e', 'console.log("ran")'], '', join(s.repo, line[1]!)).stdout, /\[exit 0\]\nran/);
});

test('init-cloud --claude-md: uses .claude/CLAUDE.md if that is what the project has', (t) => {
  const s = sandbox(t);
  mkdirSync(join(s.repo, '.claude'));
  writeFileSync(join(s.repo, '.claude/CLAUDE.md'), 'rules\n');
  assert.equal(s.run(['init-cloud', '--claude-md']).status, 0);
  assert.equal(existsSync(join(s.repo, 'CLAUDE.md')), false);
  assert.ok(readFileSync(join(s.repo, '.claude/CLAUDE.md'), 'utf8').startsWith('rules\n\n<!-- foldlens:start -->'));
});

test('init-cloud --high-mode: composable, idempotent in any order, and its batch example runs', (t) => {
  const s = sandbox(t, { CLAUDE_CODE_REMOTE: 'true' });
  const file = join(s.repo, 'CLAUDE.md');
  writeFileSync(file, '# Mine\n');
  writeFileSync(join(s.repo, 'README.md'), 'Usage: x\n');
  writeFileSync(join(s.repo, 'package.json'), '{}\n');
  assert.match(s.run(['init-cloud', '--high-mode', '--dry-run']).stdout, /merge {2}CLAUDE\.md \(fewer turns/);
  assert.equal(readFileSync(file, 'utf8'), '# Mine\n');

  assert.equal(s.run(['init-cloud', '--high-mode']).status, 0);
  const high = readFileSync(file, 'utf8');
  assert.equal(high, `# Mine\n\n${HIGH_MODE_SNIPPET}\n`);
  assert.match(s.run(['init-cloud', '--high-mode']).stdout, /keep {3}CLAUDE\.md/);
  assert.equal(readFileSync(file, 'utf8'), high);
  assert.equal(s.run(['init-cloud', '--claude-md']).status, 0);
  const both = readFileSync(file, 'utf8');
  assert.equal(both, `${high}\n${CLAUDE_MD_SNIPPET}\n`, 'the other flag leaves this block alone');
  for (const flags of [['--claude-md', '--high-mode'], ['--high-mode'], ['--claude-md'], []]) s.run(['init-cloud', ...flags]);
  assert.equal(readFileSync(file, 'utf8'), both);
  assert.equal(mergeHighMode(both.replace('**Batch first.**', 'Old text.')), both, 'an older block is refreshed in place');
  assert.throws(() => mergeHighMode('<!-- foldlens-high:end -->'), /damaged/);

  // It must keep the session where the user wants it, and stay small: every turn carries it.
  assert.match(HIGH_MODE_SNIPPET, /never lower the model or the effort/);
  assert.doesNotMatch(HIGH_MODE_SNIPPET, /sonnet|haiku|effort (?:low|medium)/i);
  assert.ok(Buffer.byteLength(HIGH_MODE_SNIPPET) < 2200);
  const settings = readFileSync(join(s.repo, '.claude/settings.json'), 'utf8');
  assert.doesNotMatch(settings, /model|effort/i, 'no model or effort is configured');

  // The example as written, by a real shell, from the committed copy alone.
  const script = /```bash\n([\s\S]+?)\n```/.exec(high)![1]!;
  spawnSync('git', ['init', '-q'], { cwd: s.repo });
  const r = spawnSync(BASH, ['-c', script], { cwd: s.repo, env: s.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\[FoldLens batch\] 5 steps, 0 failed\n/);
  assert.match(r.stdout, /1\*\tUsage: x/);
});

test('init-cloud --probe: documented frontmatter only, and a user file is not replaced', (t) => {
  const s = sandbox(t);
  assert.equal(s.run(['init-cloud']).status, 0);
  assert.equal(existsSync(join(s.repo, PROBE_FILE)), false, 'opt-in');
  assert.match(s.run(['init-cloud', '--probe']).stdout, /write {2}\.claude\/agents\/fl-probe\.md/);
  assert.equal(readFileSync(join(s.repo, PROBE_FILE), 'utf8'), PROBE_AGENT);
  assert.match(s.run(['init-cloud', '--probe']).stdout, /keep {3}\.claude\/agents/);
  const front = PROBE_AGENT.split('---')[1]!.trim().split('\n').map((l) => l.slice(0, l.indexOf(':')));
  assert.deepEqual(front, ['name', 'description', 'tools', 'model', 'omitClaudeMd']);
  assert.match(PROBE_AGENT, /^model: inherit$/m);
  writeFileSync(join(s.repo, PROBE_FILE), 'mine');
  assert.match(s.run(['init-cloud', '--probe']).stdout, /WARNING: .*left alone/);
  assert.equal(readFileSync(join(s.repo, PROBE_FILE), 'utf8'), 'mine');
});

test('batch, ledger and handoff work from the bare bundle', (t) => {
  const s = sandbox(t, { CLAUDE_CODE_REMOTE: 'true' });
  writeFileSync(join(s.repo, 'a.txt'), 'one\ntwo\n');
  const spec = JSON.stringify([{ type: 'read_slice', path: 'a.txt' }, { type: 'read_slice', path: '../foldlens.mjs' }, { type: 'exec', argv: [process.execPath, '-e', 'process.exit(4)'] }]);
  const r = s.run(['batch'], spec);
  assert.deepEqual([r.status, r.stderr], [0, '']);
  assert.match(r.stdout, /3 steps, 2 failed \| see #3 err [a-f0-9]{12} [\s\S]*2\ttwo[\s\S]*outside the allowed root[\s\S]*exit 4/);
  writeFileSync(join(s.dir, 'spec.json'), spec);
  assert.match(s.run(['batch', join(s.dir, 'spec.json')]).stdout, /3 steps/);
  assert.match(s.run(['batch', '--root', s.dir, '-'], '[{"type":"stat_summary","paths":["repo/a.txt"]}]').stdout, /2 lines, 8 bytes/);
  const bad = s.run(['batch'], '{"steps":');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not valid JSON[\s\S]*Example/);
  // An endless writer: only a reader that stops at the limit ever returns.
  const endless = spawnSync(BASH, ['-c', `yes | "${process.execPath}" "${s.bundle}" batch`], { cwd: s.repo, env: s.env, encoding: 'utf8', timeout: 8000 });
  assert.match(endless.stderr, /larger than 256KB/);
  const slow = spawnSync(BASH, ['-c', `(sleep 0.5; echo '{"steps":[{"type":"glob_count","pattern":"*"}]}') | "${process.execPath}" "${s.bundle}" batch`], { cwd: s.repo, env: s.env, encoding: 'utf8', timeout: 8000 });
  assert.match(slow.stdout, /^\[FoldLens batch\] 1 steps, 0 failed/, slow.stderr);

  assert.match(s.run(['ledger', 'list']).stdout, /no dead ends/);
  assert.match(s.run(['ledger', 'add', '--note', 'uses the wrong uniform', '--', 'node', 'render.mjs', '--frame', '7']).stdout, /recorded/);
  assert.match(s.run(['ledger', 'check', '--', 'node render.mjs --frame 9']).stdout, /^DEAD END[\s\S]*wrong uniform/);
  assert.match(s.run(['ledger', 'nope']).stderr, /usage/);
  const h = s.run(['handoff', '--goal', 'Ship', '--verified', 'a', '--verified', 'b', '--next', 'c']);
  assert.equal(h.status, 0, h.stderr);
  const state = readFileSync(join(s.repo, '.foldlens/STATE.md'), 'utf8');
  assert.ok(Buffer.byteLength(state) <= 2048);
  assert.match(state, /- Ship\n[\s\S]*- b\n- a\n[\s\S]*wrong uniform[\s\S]*- c\n/);
});

test('init-cloud: refuses broken settings and symlinks, changes nothing', (t) => {
  const s = sandbox(t);
  mkdirSync(join(s.repo, '.claude'));
  writeFileSync(join(s.repo, '.claude/settings.json'), '{ "hooks": ');
  const r = s.run(['init-cloud']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal(existsSync(join(s.repo, '.claude/hooks')), false);

  const s2 = sandbox(t);
  linkDir(s2.dir, join(s2.repo, '.claude'));
  assert.match(s2.run(['init-cloud']).stderr, /symlink/);
  assert.throws(() => mergeSettings({ hooks: { Stop: 'x' } }), /must be an array/);
});

test('hook process: exit 0 and silence on garbage, multi-byte output intact', (t) => {
  const s = sandbox(t);
  for (const input of ['', 'garbage', '{"hook_event_name":"PostToolUse"}', '\u0000\u0001', bashEvent(s.repo, 'tiny')]) {
    const r = s.run(['hook'], input);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], input.slice(0, 40));
  }
  const cyr = `${objMesh()}# сцена «герой»\n`;
  assert.ok(JSON.parse(s.run(['hook'], bashEvent(s.repo, cyr)).stdout).hookSpecificOutput);
});

test('overnight loop through real processes: one advisory in ten calls', (t) => {
  const s = sandbox(t);
  const outs = Array.from({ length: 10 }, (_, i) =>
    s.run(['hook'], JSON.stringify({ hook_event_name: 'PostToolUseFailure', session_id: 'n', cwd: s.repo, tool_name: 'Bash', tool_input: { command: 'node render.mjs' }, error: `Exit code 1\n${failingOutput(i)}` })).stdout,
  );
  assert.deepEqual(outs.map(Boolean), [false, false, true, false, false, false, false, false, false, false]);
});

test('exec: no shell, folded failure output, exit code and timeout kept', (t) => {
  const s = sandbox(t);
  writeFileSync(join(s.repo, 't.mjs'), `process.stdout.write(${JSON.stringify(testRun())}); process.exitCode = 3;`);
  const r = s.run(['exec', '--', process.execPath, 't.mjs']);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /^\[exit 3\]\n\[FoldLens fl_[a-f0-9]{12}\] test-runner/);
  assert.match(r.stdout, /expected 0\.82 to be close to 0\.5/);

  const payload = `$(touch pwned) \`touch pwned\` ; touch pwned "' \n | touch pwned`;
  const echo = s.run(['exec', '--', process.execPath, '-e', 'console.log(process.argv[1])', payload]);
  assert.ok(echo.stdout.includes(payload));
  assert.equal(existsSync(join(s.repo, 'pwned')), false);
  assert.match(s.run(['exec', '--', 'no-such-program-xyz']).stdout, /cannot start: ENOENT/);
  assert.match(s.run(['exec', '--timeout', '1', '--', process.execPath, '-e', 'setInterval(()=>{},1e3)']).stdout, /timed out after 1s/);
});

test('MCP: five static tools, small schema, errors are results', async (t) => {
  assert.deepEqual(TOOLS.map((x) => x.name), ['fl_exec', 'fl_search', 'fl_read', 'fl_checkpoint', 'fl_xray']);
  assert.ok(JSON.stringify(TOOLS).length < 1400, `schema is ${JSON.stringify(TOOLS).length} bytes`);

  // Registered before the sandbox, so it runs first: Windows cannot delete the folder of a live process.
  let child!: ChildProcessByStdio<Writable, Readable, null>;
  t.after(async () => {
    const ended = once(child, 'exit');
    child.kill();
    await ended;
  });
  const s = sandbox(t);
  child = spawn(process.execPath, [s.bundle, 'mcp'], { cwd: s.repo, env: s.env, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map<number, (v: any) => void>();
  createInterface({ input: child.stdout }).on('line', (l) => {
    const m = JSON.parse(l);
    waiting.get(m.id)?.(m);
  });
  let n = 0;
  const rpc = (method: string, params: unknown = {}): Promise<any> => {
    const id = ++n;
    const p = new Promise((r) => waiting.set(id, r));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return p;
  };
  const call = async (name: string, args: unknown = {}) => (await rpc('tools/call', { name, arguments: args })).result;

  assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).result.protocolVersion, '2025-06-18');
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const before = JSON.stringify((await rpc('tools/list')).result);
  writeFileSync(join(s.repo, 'hero.obj'), objMesh());
  const exec = await call('fl_exec', { cmd: process.execPath, args: ['-e', 'process.stdout.write(require("fs").readFileSync("hero.obj"))'] });
  const id = /fl_[a-f0-9]{12}/.exec(exec.content[0].text)![0];
  assert.match((await call('fl_read', { id, lines: '1-2' })).content[0].text, /mtllib hero\.mtl/);
  assert.match((await call('fl_search', { query: 'Glass' })).content[0].text, new RegExp(id));
  assert.match((await call('fl_checkpoint', { note: 'use fov 35' })).content[0].text, /saved/);
  for (const [name, args] of [['fl_read', { id: '../../etc/passwd' }], ['fl_read', {}], ['fl_exec', { cmd: 'x', args: 'rm -rf /' }], ['nope', {}], ['fl_xray', {}]] as const) assert.equal((await call(name, args)).isError, true, name);
  assert.equal((await rpc('bogus')).error.code, -32601);
  assert.equal(JSON.stringify((await rpc('tools/list')).result), before, 'tool list never changes');
});

test('CLI: xray sample and fixture, bench, purge, help, unknown command', (t) => {
  const s = sandbox(t);
  assert.match(s.run(['xray', '--sample']).stdout, /FIX FIRST/);
  const fixture = fileURLToPath(new URL('../fixtures/overnight-3d-session.jsonl', import.meta.url));
  assert.equal(JSON.parse(s.run(['xray', fixture, '--json']).stdout).source, 'transcript');
  assert.match(s.run(['xray']).stderr, /no session found/);
  assert.match(s.run(['xray', '--turns', '--sample']).stdout, /SEQUENTIAL CHAINS/);
  assert.match(s.run(['xray', '--turns', '--md', fixture]).stdout, /## Dead-end repeats/);
  assert.equal(JSON.parse(s.run(['xray', '--turns', '--json', fixture]).stdout).weights.output, 100);
  assert.match(s.run(['bench']).stdout, /\| Control: 2KB output \(hook\) \| 2\.0KB \| 2\.0KB \| 2\.0KB \| 0% \|/);
  s.run(['hook'], bashEvent(s.repo, objMesh()));
  assert.match(s.run(['purge', '--dry-run']).stdout, /would delete 1 archives/);
  assert.match(s.run(['purge', '--older-than', '']).stderr, /needs a number/);
  assert.match(s.run(['purge']).stdout, /deleted 1 archives/);
  assert.match(s.run(['purge']).stdout, /nothing to delete/);
  assert.equal(s.run(['nope']).status, 1);
  assert.equal(s.run([]).status, 0);
});


test('blender-query is bundled and emits the exact source without running Blender', (t) => {
  const s = sandbox(t);
  const result = s.run(['blender-query']);
  assert.equal(result.status, 0);
  const expected = readFileSync(new URL('../skills/foldlens/blender_query.py', import.meta.url), 'utf8');
  assert.equal(result.stdout.replace(/\r\n/g, '\n'), expected.replace(/\r\n/g, '\n'));
  assert.notEqual(s.run(['blender-query', '--arbitrary']).status, 0);
});
