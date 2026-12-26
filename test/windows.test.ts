/** Windows rules. The pure ones run on every system; the rest needs the real thing and runs in CI on windows-latest. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join, parse } from 'node:path';
import { test } from 'node:test';
import { confine, globCount, readSlice } from '../src/batch/files.ts';
import { parseBatchHeader } from '../src/batch/index.ts';
import { apiJson, blenderLog, objMesh, testRun } from '../src/bench/fixtures.ts';
import { capture } from '../src/cli/exec.ts';
import { initCloud, mergeClaudeMd, mergeHighMode, mergeSettings, PROBE_FILE } from '../src/cli/init-cloud.ts';
import { loadConfig } from '../src/core/config.ts';
import { decodeText, inside, realPath, replaceFile, uniformPath } from '../src/core/platform.ts';
import { findOnWindows, launchOnWindows, shimTarget, type Host } from '../src/core/program.ts';
import { errorHash, isErrorLine, isSourceFile } from '../src/core/text.ts';
import { handoff } from '../src/handoff/index.ts';
import { FRAME, VENDOR_FRAME } from '../src/folders/shared.ts';
import { Store } from '../src/store/store.ts';
import { findTranscript, loadSession } from '../src/xray/model.ts';
import { fold, linkDir, project, tempDir } from './helpers.ts';

const onWindows = { skip: process.platform === 'win32' ? false : 'needs Windows' };
const crlf = (s: string): string => s.replaceAll('\n', '\r\n');
const NODE = process.execPath;

test('windows paths: drives, case, siblings, UNC and device paths', () => {
  const at = (path: string, exact = false): boolean => inside('C:\\Work\\Repo', path, { windows: true, exact });
  for (const p of ['C:\\Work\\Repo', 'c:\\work\\repo\\src\\a.ts', 'C:\\Work\\Repo\\x']) assert.ok(at(p), p);
  for (const p of ['C:\\Work\\Repo-evil\\x', 'C:\\Work', 'D:\\Work\\Repo\\x', '\\\\server\\share\\x', '\\\\?\\C:\\Work\\Repo\\x', '\\\\.\\C:\\Work\\Repo', '\\\\localhost\\C$\\Work\\Repo\\x']) assert.ok(!at(p), p);
  assert.ok(inside('C:\\', 'c:\\x', { windows: true }));
  assert.ok(!at('C:\\Work\\repo\\x', true), 'two real paths that differ in case are two folders');
  assert.ok(!inside('/w/Repo', '/w/repo/x', { windows: false }));

  assert.equal(uniformPath('c:\\w\\src\\a.ts'), 'C:/w/src/a.ts');
  for (const p of ['/w/a.ts', 'a\\b', '\\\\server\\share\\a', 'c:']) assert.equal(uniformPath(p), p);
  assert.ok(isSourceFile('C:\\w\\Dockerfile') && isSourceFile('C:\\w\\a.ts'));
});

const NPM_SHIM = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\..\\typescript\\bin\\tsc" %*\r\n';

function host(files: Record<string, string>, PATH = 'C:\\bin;"C:\\Program Files\\nodejs"; ;relative;.'): Host {
  const all = new Map(Object.entries(files).map(([k, v]) => [k.toLowerCase(), v]));
  return { env: { PATH, SystemRoot: 'C:\\Windows' }, isFile: (p) => all.has(p.toLowerCase()), read: (p) => all.get(p.toLowerCase())! };
}

test('windows programs: found on PATH only, never in the project folder', () => {
  const h = host({ 'C:\\repo\\git.exe': '', 'C:\\repo\\relative\\git.exe': '', 'C:\\Program Files\\nodejs\\npm.cmd': '', 'C:\\Program Files\\nodejs\\npm': '', 'C:\\bin\\tool.exe': '', 'C:\\bin\\tool.cmd': '', 'C:\\bin\\python3.11.exe': '' });
  const find = (cmd: string): string | null => findOnWindows(cmd, 'C:\\repo', h);
  assert.equal(find('git'), null, 'a program planted in the repository does not run');
  assert.equal(find('.\\git'), 'C:\\repo\\git.exe', 'unless it is asked for by path');
  assert.equal(find('./GIT.EXE'), 'C:\\repo\\GIT.EXE');
  assert.equal(find('npm'), 'C:\\Program Files\\nodejs\\npm.cmd', 'not the shell script next to it');
  assert.equal(find('tool'), 'C:\\bin\\tool.exe');
  assert.equal(find('tool.cmd'), 'C:\\bin\\tool.cmd');
  assert.equal(find('python3.11'), 'C:\\bin\\python3.11.exe');
  assert.equal(launchOnWindows('nope', [], 'C:\\repo', h), null);
});

test('windows batch files: shims start node directly, others get no character that cmd.exe reads', () => {
  const h = host({ 'C:\\repo\\node_modules\\.bin\\tsc.cmd': NPM_SHIM, 'C:\\repo\\node_modules\\typescript\\bin\\tsc': '', 'C:\\Program Files\\nodejs\\node.exe': '', 'C:\\Program Files\\nodejs\\npm.cmd': '@ECHO OFF', 'C:\\100%\\x.cmd': '' });
  assert.deepEqual(launchOnWindows('node_modules/.bin/tsc', ['a&b', '%PATH%'], 'C:\\repo', h), { file: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\repo\\node_modules\\typescript\\bin\\tsc', 'a&b', '%PATH%'], verbatim: false });
  const pnpm = '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\x\\cli.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\..\\x\\cli.js" %*\r\n)';
  assert.equal(shimTarget('C:\\r\\bin\\x.cmd', pnpm), 'C:\\r\\x\\cli.js');
  for (const s of [`@SET NODE_PATH=C:\\x\r\n${pnpm}`, NPM_SHIM.replace('_prog=node"', '_prog=python"'), '@echo hi %*']) assert.equal(shimTarget('C:\\r\\bin\\x.cmd', s), null);

  const npm = (...args: string[]) => launchOnWindows('npm', args, 'C:\\repo', h)!;
  assert.deepEqual(npm('run', 'a b', '', 'C:\\dir x\\'), { file: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/v:off', '/c', '""C:\\Program Files\\nodejs\\npm.cmd" run "a b" "" "C:\\dir x\\\\""'], verbatim: true });
  for (const c of ['"', '%', '!', '^', '&', '|', '<', '>', '(', ')', '\r', '\n', '\0']) assert.throws(() => npm('test', `x${c}calc`), /argument 2 contains a character that cmd\.exe would interpret/, JSON.stringify(c));
  assert.throws(() => launchOnWindows('C:\\100%\\x.cmd', [], 'C:\\repo', h), /path of x\.cmd/);
  assert.throws(() => launchOnWindows('npm', [], '\\\\server\\share', h), /network folder/);
});

test('CRLF: every folder gives the same fold as with LF', () => {
  const diff = ['diff --git a/x.ts b/x.ts', '--- a/x.ts', '+++ b/x.ts', '@@ -1,400 +1,400 @@', ...Array.from({ length: 400 }, (_, i) => `${i % 2 ? '+' : '-'}const value${i} = ${i};`)].join('\n');
  const log = Array.from({ length: 200 }, (_, i) => `2026-01-01 10:00:${String(i % 60).padStart(2, '0')} ${i === 77 ? 'ERROR db down' : `INFO request ${i}`}`).join('\n');
  const samples: [string, string, string][] = [['geometry-asset', objMesh(), 'cat hero.obj'], ['git-diff', diff, 'git diff'], ['test-runner', testRun(), 'npm test'], ['server-log', log, 'cat app.txt'], ['build-log', blenderLog(), 'blender -b x.blend -a'], ['json', JSON.stringify(JSON.parse(apiJson()), null, 1), 'curl x']];
  const body = (s: string): string => s.slice(s.indexOf('\n'));
  for (const [name, text, command] of samples) {
    const lf = fold(text, { command })!;
    const cr = fold(crlf(text), { command })!;
    assert.equal(lf.folder, name);
    assert.equal(cr.folder, name);
    assert.equal(body(cr.text), body(lf.text), name);
  }
});

test('git-diff: a change of line endings is named, not shown as identical lines', () => {
  const old = Array.from({ length: 150 }, (_, i) => `const some_long_name_${i} = "${i}";`);
  const text = ['diff --git a/x.ts b/x.ts', '--- a/x.ts', '+++ b/x.ts', '@@ -1,150 +1,150 @@', ...old.map((l) => `-${l}`), ...old.map((l) => `+${l}\r`)].join('\n');
  const f = fold(text, { command: 'git diff' })!;
  assert.match(f.text, /--- x\.ts\nonly line endings changed/);
  assert.doesNotMatch(f.text, /some_long_name/);

  // A moved line is also the same text on both sides, but at another place, in one hunk or in two (git diff -U0).
  const filler = ['diff --git a/y.ts b/y.ts', '@@ -1,200 +1,1 @@', ...Array.from({ length: 200 }, (_, i) => `-const removed_long_name_${i} = "${i}";`)];
  for (const between of [' foo();', '@@ -9,0 +9,1 @@']) {
    const moved = fold(['diff --git a/x.ts b/x.ts', '@@ -1,3 +1,3 @@', '-alpha();', between, '+alpha();', ...filler].join('\n'), { command: 'git diff' })!;
    assert.doesNotMatch(moved.text, /only line endings/);
    assert.match(moved.text, /-alpha\(\);\n(?:@@.*\n)?\+alpha\(\);/);
  }
});

test('Windows logs: locations, vendor frames, temp paths and error wording', () => {
  const lines = Array.from({ length: 60 }, (_, i) => `C:\\repo\\src\\file${i}.cpp(${i + 10}): error C2065: 'x': undeclared identifier`);
  const f = fold(lines.join('\r\n'), { command: 'cmake --build .' })!;
  assert.match(f.text, /48 more errors like the ones above, at: C:\\repo\\src\\file12\.cpp\(22\)/);
  for (const l of ['    at run (C:\\r\\node_modules\\jest\\x.js:1:2)', '  File "C:\\Python312\\Lib\\unittest\\case.py", line 58, in run', '  File "C:\\v\\Lib\\site-packages\\x.py", line 5']) assert.ok(FRAME.test(l) && VENDOR_FRAME.test(l), l);
  assert.ok(!VENDOR_FRAME.test('    at main (C:\\repo\\src\\internal\\app.ts:1:2)'));
  assert.ok(isErrorLine("'blender' is not recognized as an internal or external command,") && isErrorLine('EXCEPTION_ACCESS_VIOLATION at 0x1'));
  const at = (tmp: string): string => errorHash(`Error: cannot open C:\\Users\\Ann Lee\\AppData\\Local\\Temp\\${tmp}\\scene.blend for reading`);
  assert.equal(at('run-abc'), at('other-xyz'));
  assert.deepEqual(parseBatchHeader('[FoldLens batch] 2 steps, 1 failed | see #1 err 0123456789ab npm test\r\n#1'), { failed: true, hash: '0123456789ab', signature: 'npm test' });
  assert.deepEqual(parseBatchHeader('[FoldLens batch] 2 steps, 0 failed\r\n#1'), { failed: false });
});

test('hooks: one file in two Windows spellings is one file; a quoted path with spaces is a batch', (t) => {
  const p = project(t);
  const body = `${'const x = 1;\r\n'.repeat(400)}`;
  assert.equal(p.read('c:\\w\\a.ts', body), null);
  assert.equal(p.read('C:/w/a.ts', body), null);
  assert.match(p.read('C:\\w\\a.ts', body).additionalContext, /C:\/w\/a\.ts .* read 3 times/);
  p.bash('node "C:/Users/Ann Lee/foldlens.mjs" batch x.json', '[FoldLens batch] 2 steps, 1 failed | see #1 err 0123456789ab npm test\n#1');
  const last = p.store.events('sess-1').findLast((e) => e.e === 'tool');
  assert.ok(last?.e === 'tool' && !last.ok && last.s === 'npm test');
});

test('init-cloud: idempotent in a CRLF checkout, portable paths, and no damage to other encodings', (t) => {
  const root = tempDir(t);
  const bundle = Buffer.from('// bundle\nrun();\n');
  const all = { dryRun: false, claudeMd: true, highMode: true, probe: true };
  writeFileSync(join(root, 'CLAUDE.md'), '# Mine\r\n\r\ntext');
  writeFileSync(join(root, '.gitignore'), 'node_modules');
  initCloud(root, bundle, all);
  const files = ['CLAUDE.md', '.gitignore', '.claude/settings.json', '.claude/hooks/foldlens/foldlens.mjs', PROBE_FILE];
  const read = (f: string): string => readFileSync(join(root, f), 'utf8');
  assert.doesNotMatch(read('CLAUDE.md'), /[^\r]\n/, 'the block uses the line endings of the file');
  assert.doesNotMatch(read('.claude/settings.json'), /\\\\|[A-Za-z]:\//, 'no system-specific path is committed');
  assert.match(read('.claude/settings.json'), /"\$\{CLAUDE_PROJECT_DIR\}\/\.claude\/hooks\/foldlens\/foldlens\.mjs"/);

  // What Git for Windows leaves after a checkout with core.autocrlf.
  for (const f of files) writeFileSync(join(root, f), crlf(read(f).replaceAll('\r\n', '\n')));
  const before = files.map(read);
  const again = initCloud(root, bundle, all);
  for (const a of again.actions) assert.match(a, /^keep/);
  assert.deepEqual(files.map(read), before);
  const md = read('CLAUDE.md');
  assert.equal(mergeHighMode(mergeClaudeMd(md.replace('Noisy commands', 'Old'))), md);

  const old = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node', args: ['C:\\r\\.claude\\hooks\\foldlens\\foldlens.mjs', 'hook'] }] }] } };
  assert.equal((mergeSettings(old)['hooks'] as { Stop: unknown[] }).Stop.length, 1, 'an entry with backslashes is replaced, not doubled');

  // Windows PowerShell 5.1: a BOM is fine for JSON, UTF-16 text is refused untouched.
  writeFileSync(join(root, '.claude/settings.json'), '\uFEFF{"model":"x"}');
  initCloud(root, bundle, all);
  assert.equal(JSON.parse(read('.claude/settings.json')).model, 'x');
  const utf16 = Buffer.from('\uFEFFdist\r\n', 'utf16le');
  writeFileSync(join(root, '.gitignore'), utf16);
  assert.throws(() => initCloud(root, bundle, all), /\.gitignore is not UTF-8/);
  assert.deepEqual(readFileSync(join(root, '.gitignore')), utf16);
});

test('files written by PowerShell: BOM, UTF-16 and CRLF are read, and lines match', (t) => {
  const root = realPath(tempDir(t));
  for (const [name, buf] of [['bom', Buffer.from('\uFEFFfirst\r\nlast\r\n')], ['utf16', Buffer.from('\uFEFFfirst\r\nlast\r\n', 'utf16le')]] as const) {
    assert.equal(decodeText(buf), 'first\r\nlast\r\n');
    writeFileSync(join(root, name), buf);
    assert.equal(readSlice(root, { type: 'read_slice', path: name, match: '^(first|last)$' }, 1e6).body, '1\tfirst\n2\tlast', name);
  }
  writeFileSync(join(root, 'foldlens.config.json'), '\uFEFF{"thresholdBytes":8192}');
  assert.deepEqual([loadConfig(root).config.thresholdBytes, loadConfig(root).problems], [8192, []]);
});

test('handoff: CRLF in statements and transcript does not reach STATE.md', (t) => {
  const p = project(t);
  const transcript = join(p.dir, 't.jsonl');
  writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { content: 'Build it.\r\nNever use WSL.' } })}\r\n`);
  const { text } = handoff(p.dir, p.store, { next: 'one\r\ntwo' }, { transcriptPath: transcript, recall: 'r' });
  assert.doesNotMatch(text, /\r/);
  assert.match(text, /- Build it\. Never use WSL\.\n[\s\S]*- one two\n/);
  assert.equal(handoff(p.dir, p.store, {}, { transcriptPath: transcript, recall: 'r' }).text.slice(60), text.slice(60));
});

test('xray: a newer transcript with only /context is not "the latest session"', (t) => {
  const p = project(t);
  const before = process.env['CLAUDE_CONFIG_DIR'];
  process.env['CLAUDE_CONFIG_DIR'] = join(p.dir, 'claude');
  t.after(() => (before === undefined ? delete process.env['CLAUDE_CONFIG_DIR'] : (process.env['CLAUDE_CONFIG_DIR'] = before)));
  const dir = join(p.dir, 'claude/projects', realPath(p.dir).replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const put = (name: string, ageS: number, lines: object[]): string => {
    const file = join(dir, name);
    writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\r\n`).join(''));
    const at = new Date(Date.now() - ageS * 1000);
    utimesSync(file, at, at);
    return file;
  };
  const context = [{ type: 'user', message: { role: 'user', content: '<command-name>/context</command-name>' } }, { type: 'user', message: { role: 'user', content: '<local-command-stdout>Context Usage</local-command-stdout>' } }];
  const empty = put('b.jsonl', 10, context);
  put('c.jsonl', 5, [...context, { type: 'assistant', message: { id: 'm', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } }]);
  put('d.jsonl', 1, []);
  assert.equal(findTranscript(realPath(p.dir)), null);
  assert.throws(() => loadSession(undefined, realPath(p.dir), p.store), /no session found/);
  const real = put('a.jsonl', 60, [{ type: 'user', message: { content: 'hi' } }, { type: 'assistant', message: { id: 'm1', model: 'claude-x', content: [{ type: 'text', text: 'hello' }], usage: { input_tokens: 5, output_tokens: 2 } } }]);
  assert.equal(findTranscript(realPath(p.dir)), real);
  assert.equal(loadSession(undefined, realPath(p.dir), p.store).path, real);
  assert.throws(() => loadSession(empty, p.dir, p.store), /only local commands such as \/context/, 'an explicit path is taken at its word');
});

// --- real Windows ---------------------------------------------------------------------------

test('Windows: one folder, one store, whatever the spelling; nothing outside is reached', onWindows, (t) => {
  const root = realPath(tempDir(t));
  assert.doesNotMatch(root, /~\d/, '8.3 names are expanded');
  mkdirSync(join(root, 'Src'));
  writeFileSync(join(root, 'Src/a.ts'), 'x\r\n');
  assert.equal(Store.forProject(root.toUpperCase()).dir, Store.forProject(root.toLowerCase()).dir);
  assert.equal(realPath(root.toLowerCase()), root);
  const file = join(root, 'Src', 'a.ts');
  for (const p of ['src\\A.TS', 'SRC/a.ts', file.toUpperCase(), file.toLowerCase(), 'src\\..\\src\\a.ts']) assert.equal(confine(root, p), file, p);
  const other = parse(root).root.startsWith('C') ? 'D:' : 'C:';
  const started = Date.now();
  for (const p of ['..\\x', 'src\\..\\..\\x', `${other}\\x`, `${other}x`, '\\\\localhost\\C$\\Windows\\win.ini', '//localhost/C$/Windows/win.ini', '\\\\?\\C:\\Windows\\win.ini', '\\\\.\\C:\\Windows\\win.ini', 'C:\\Windows\\win.ini', '\\Windows\\win.ini', '\\\\foldlens.invalid\\share\\x']) assert.throws(() => confine(root, p), /outside the allowed root/, p);
  assert.ok(Date.now() - started < 1000, 'refused before the network is asked');
  linkDir('C:\\Windows', join(root, 'junction'));
  assert.throws(() => confine(root, 'junction\\win.ini'), /outside the allowed root/);
  for (const pattern of ['Src\\*.ts', 'Src/*.ts', '**\\*.ts']) assert.match(globCount(root, { type: 'glob_count', pattern }).title, /: 1 files$/);
});

const run = (cmd: string, args: string[], cwd: string, timeoutMs = 30_000) => capture({ cmd, args, cwd, timeoutMs, maxBytes: 1e6 });

test('Windows: npm, shims and batch files start, and no argument becomes a command', onWindows, async (t) => {
  const dir = realPath(tempDir(t));
  assert.match((await run('npm', ['--version'], dir)).output, /^\d+\.\d+\.\d+/);
  writeFileSync(join(dir, 'show args.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
  writeFileSync(join(dir, 'show.cmd'), `@"${NODE}" "%~dp0show args.js" %*\r\n@exit /b 5\r\n`);
  const safe = ['plain', 'two words', '', 'a=b', 'a,b;c', 'C:\\dir x\\', '--flag', '*', "it's", '$x', 'кириллица'];
  const ok = await run('.\\show', safe, dir);
  assert.deepEqual([ok.code, JSON.parse(ok.output)], [5, safe], ok.note);
  for (const evil of ['x&echo.>pwned', '"&echo.>pwned&"', '%COMSPEC%', 'x|echo.>pwned', 'x\r\necho.>pwned', '^&echo.>pwned']) {
    const r = await run('.\\show.cmd', [evil], dir);
    assert.deepEqual([r.code, r.output], [126, ''], evil);
  }
  assert.equal(existsSync(join(dir, 'pwned')), false);
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin/tsc.cmd'), NPM_SHIM.replace('..\\typescript\\bin\\tsc', '..\\show args.js'));
  const evil = ['a&b', '%PATH%', '"q"', 'x|y', '(z)', '^'];
  assert.deepEqual(JSON.parse((await run('bin/tsc', evil, dir)).output), evil, 'behind a shim every argument arrives as it is');

  writeFileSync(join(dir, 'where.cmd'), '@echo planted\r\n');
  assert.doesNotMatch((await run('where', ['node'], dir)).output, /planted/);
  assert.match((await run('no-such-program', [], dir)).note, /cannot start: ENOENT/);
});

test('Windows: a timeout stops the whole tree behind a batch file', onWindows, async (t) => {
  const dir = realPath(tempDir(t));
  const marker = join(dir, 'survived');
  writeFileSync(join(dir, 'late.js'), `console.log('up'); setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, ''), 4000);`);
  writeFileSync(join(dir, 'slow.cmd'), `@"${NODE}" "%~dp0late.js"\r\n`);
  const started = Date.now();
  const r = await run('.\\slow.cmd', [], dir, 1500);
  assert.deepEqual([r.code, r.note], [137, '[timed out after 2s]']);
  assert.ok(Date.now() - started < 3900, `${Date.now() - started}ms`);
  await new Promise((ok) => setTimeout(ok, 3500));
  assert.equal(existsSync(marker), false);
});

test('Windows: a file that is open elsewhere is replaced once it is free', onWindows, (t) => {
  const dir = tempDir(t);
  const target = join(dir, 'state.json');
  writeFileSync(target, 'old');
  writeFileSync(`${target}.tmp`, 'new');
  // PowerShell holds the file without sharing it, reports that, and lets go after 150 ms. No cmdlet: loading one takes longer than that.
  const script = `$f=[IO.File]::Open('${target}','Open','Read','None'); [IO.File]::WriteAllText('${target}.held',''); [Threading.Thread]::Sleep(150); $f.Close()`;
  spawnSync('cmd.exe', ['/d', '/c', 'start', '/b', 'powershell', '-NoProfile', '-Command', script], { stdio: 'ignore' });
  for (let i = 0; i < 200 && !existsSync(`${target}.held`); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  assert.ok(existsSync(`${target}.held`));
  replaceFile(`${target}.tmp`, target);
  assert.equal(readFileSync(target, 'utf8'), 'new');
});
