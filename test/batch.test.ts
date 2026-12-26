import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fairShare, parseBatchHeader, parseSpec, runBatch, shorten } from '../src/batch/index.ts';
import { confine, globCount, globToRegex, matchLines, statSummary } from '../src/batch/files.ts';
import { testRun } from '../src/bench/fixtures.ts';
import { realPath } from '../src/core/platform.ts';
import { byteLen, commandSignature, errorHash } from '../src/core/text.ts';
import { Store } from '../src/store/store.ts';
import { allBytes, cfg, linkDir, linkFile, recall, tempDir } from './helpers.ts';

const NODE = process.execPath;

function setup(t: TestContext) {
  const dir = realPath(tempDir(t));
  const root = join(dir, 'repo');
  mkdirSync(join(root, 'src/deep'), { recursive: true });
  writeFileSync(join(dir, 'outside.txt'), 'OUTSIDE\n');
  writeFileSync(join(root, 'src/a.ts'), Array.from({ length: 300 }, (_, i) => `export const a${i} = ${i};`).join('\n') + '\n');
  writeFileSync(join(root, 'src/deep/b.ts'), 'const needle = 1;\n// Needle two\n');
  const store = new Store(join(dir, 'store'));
  const run = async (steps: unknown[], more: object = {}) => runBatch(parseSpec(JSON.stringify({ steps, ...more })), { root, cfg: cfg(), store, recall });
  return { dir, root, store, run };
}

test('batch: every step type in one call, numbered, in order', async (t) => {
  const s = setup(t);
  const r = await s.run([
    { type: 'read_slice', path: 'src/a.ts', lines: '10-12' },
    { type: 'read_slice', path: 'src/deep/b.ts', match: 'needle', ignore_case: true },
    { type: 'read_slice', path: 'src/a.ts', match: '^export const a(5|7) ', context: 1 },
    { type: 'stat_summary', paths: ['src/deep/b.ts', 'src'] },
    { type: 'glob_count', pattern: 'src/**/*.ts' },
    { type: 'exec', argv: [NODE, '-e', 'console.log(process.cwd())'] },
  ]);
  assert.equal(r.failed, 0);
  assert.match(r.text, /^\[FoldLens batch\] 6 steps, 0 failed\n#1 read_slice src\/a\.ts lines 10-12 of 300\n10\texport const a9 = 9;\n11\t.*\n12\t.*\n#2 /);
  assert.match(r.text, /#2 .*: 2 of 2 lines match\n1\tconst needle = 1;\n2\t\/\/ Needle two\n/);
  assert.match(r.text, /5\texport const a4 = 4;\n6\*\texport const a5 = 5;\n7\t.*\n8\*\texport const a7/);
  assert.match(r.text, /src\/deep\/b\.ts: 2 lines, 32 bytes, sha256 [a-f0-9]{16}\nsrc: directory, 2 entries/);
  assert.match(r.text, /#5 glob_count src\/\*\*\/\*\.ts: 2 files\nsrc\/a\.ts\nsrc\/deep\/b\.ts/);
  assert.ok(r.text.endsWith(`exit 0\n${s.root}`), 'programs start in the root');
});

test('batch: no path leaves the root, by any route', async (t) => {
  const s = setup(t);
  // Without the right to create it, link.txt becomes a link to a folder: still a way out.
  if (!linkFile(t, join(s.dir, 'outside.txt'), join(s.root, 'link.txt'))) linkDir(s.dir, join(s.root, 'link.txt'));
  linkDir(s.dir, join(s.root, 'linkdir'));
  // A sibling folder whose name merely starts like the root.
  mkdirSync(`${s.root}-evil`);
  writeFileSync(`${s.root}-evil/x`, 'OUTSIDE');
  const paths = ['../outside.txt', 'src/../../outside.txt', join(s.dir, 'outside.txt'), '/etc/passwd', 'link.txt', 'linkdir/outside.txt', '../repo-evil/x', 'src/a.ts\0.png', '..'];
  const r = await s.run([
    ...paths.map((path) => ({ type: 'read_slice', path })),
    ...paths.slice(0, 7).map((p) => ({ type: 'stat_summary', paths: [p] })),
    ...['..', 'linkdir', '/etc'].map((path) => ({ type: 'glob_count', pattern: '*', path })),
    ...['../*', '/etc/*', 'src/../../*'].map((pattern) => ({ type: 'glob_count', pattern })),
    { type: 'exec', argv: [NODE, '-e', 'console.log("RAN")'], cwd: '..' },
    { type: 'exec', argv: [NODE, '-e', 'console.log("RAN")'], cwd: 'linkdir' },
  ]);
  assert.equal(r.failed, r.steps, r.text);
  assert.doesNotMatch(r.text, /OUTSIDE|root:|\nRAN/);
  for (const p of paths) assert.throws(() => confine(s.root, p), /outside|NUL/, JSON.stringify(p));
  assert.equal(confine(s.root, join(s.root, 'src/a.ts')), join(s.root, 'src/a.ts'), 'absolute paths inside are fine');
  // The walk does not follow links either.
  assert.match((await s.run([{ type: 'glob_count', pattern: '**/*' }])).text, /: 2 files/);
});

test('batch: injection payloads reach the program as one literal argument', async (t) => {
  const s = setup(t);
  const marker = join(s.root, 'pwned');
  const payloads = [`$(touch ${marker})`, `\`touch ${marker}\``, `; touch ${marker}`, `| touch ${marker}`, `&& touch ${marker}`, `"; touch ${marker}; "`, `'; touch ${marker}; '`, `x\ntouch ${marker}`, `> ${marker}`, '--version', '*'];
  const r = await s.run(payloads.map((p) => ({ type: 'exec', argv: [NODE, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', p] })));
  assert.equal(r.failed, 0, r.text);
  for (const p of payloads) assert.ok(r.text.includes(JSON.stringify([p])), p);
  // The program name is not interpreted either.
  const names = await s.run([{ type: 'exec', argv: [`touch ${marker}`] }, { type: 'exec', argv: [`${NODE};touch`, marker] }, { type: 'read_slice', path: `$(touch ${marker})` }, { type: 'glob_count', pattern: `$(touch ${marker})`.replaceAll('/', '') }]);
  assert.match(names.text, /cannot start: ENOENT/);
  assert.equal(existsSync(marker), false);
});

test('batch: malformed steps fail alone, a malformed spec fails as a whole', async (t) => {
  const s = setup(t);
  const bad: [unknown, RegExp][] = [
    [{ type: 'exec', argv: 'npm test' }, /must be an array/],
    [{ type: 'exec', argv: [] }, /array of 1-256/],
    [{ type: 'exec', argv: [NODE, 5] }, /array of 1-256/],
    [{ type: 'exec', argv: ['bash', '-c', 'echo hi'] }, /inline shell code/],
    [{ type: 'exec', argv: ['/bin/sh', '-ec', 'echo hi'] }, /inline shell code/],
    [{ type: 'exec', argv: [NODE, '-v'], timeout: 5 }, /unknown field "timeout"/],
    [{ type: 'exec', argv: [NODE, '-v'], timeout_s: -1 }, /must be a number/],
    [{ type: 'read_slice', path: 'src/a.ts', lines: '9-2' }, /empty/],
    [{ type: 'read_slice', path: 'src/a.ts', lines: '1;2' }, /must look like/],
    [{ type: 'read_slice', path: 'src/a.ts', match: '(' }, /invalid pattern/],
    [{ type: 'read_slice', path: 'nope.ts' }, /not found/],
    [{ type: 'read_slice', path: 'src' }, /not a regular file|EISDIR|directory/],
    [{ type: 'nope' }, /must be one of/],
    [null, /must be an object/],
    ['exec', /must be an object/],
  ];
  const r = await s.run([...bad.map(([b]) => b), { type: 'exec', argv: [NODE, '-e', 'console.log("still ran")'] }]);
  assert.equal(r.failed, bad.length, r.text);
  bad.forEach(([, re], i) => assert.match(r.text.split(new RegExp(`^#${i + 1} `, 'm'))[1]!.split(/^#\d+ /m)[0]!, re));
  assert.match(r.text, /still ran/);

  for (const x of ['', '{', '42', '{}', '{"steps":[]}', '{"steps":{}}', '{"steps":[1],"shell":true}', JSON.stringify({ steps: Array(41).fill({}) }), '{"steps":[1],"max_bytes":1e9}', `{"steps":["${'x'.repeat(300_000)}"]}`]) assert.throws(() => parseSpec(x), Error, x.slice(0, 40));
});

test('batch: timeouts stop the whole process group, then the batch goes on', async (t) => {
  const s = setup(t);
  const marker = join(s.root, 'grandchild');
  const child = `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>require("fs").writeFileSync(${JSON.stringify(marker)}, ""), 2500)'], {stdio:'inherit'}); setInterval(()=>{}, 1000)`;
  const started = Date.now();
  const r = await s.run([{ type: 'exec', argv: [NODE, '-e', `console.log('partial'); ${child}`], timeout_s: 1 }, { type: 'read_slice', path: 'src/a.ts', lines: '1' }]);
  assert.ok(Date.now() - started < 2400);
  assert.match(r.text, /exit 137, 1s\n\[timed out after 1s\]\npartial\n#2 .*\n1\texport/);
  assert.equal(r.failed, 1);
  await new Promise((ok) => setTimeout(ok, 2200));
  assert.equal(existsSync(marker), false, 'the grandchild was stopped too');

  const budget = await s.run([{ type: 'exec', argv: [NODE, '-e', 'setInterval(()=>{},1e3)'], timeout_s: 60 }, { type: 'exec', argv: [NODE, '-v'] }], { timeout_s: 1 });
  assert.match(budget.text, /timed out after 1s[\s\S]*#2 .*ERROR\nskipped: the time for this batch is used up/);
});

test('batch: a hostile pattern is stopped, not waited for', () => {
  const started = Date.now();
  assert.throws(() => matchLines('(a+)+$', '', [`${'a'.repeat(50)}b`], 150), /takes too long/);
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(matchLines('b', '', ['a', 'b', 'cb']), [1, 2]);
  // The pattern is data: it cannot run code in the sandbox or outside it.
  assert.throws(() => matchLines('/; process.exit(1); (', '', ['x']), /invalid pattern/);
});

test('batch: secrets reach neither the output nor the disk', async (t) => {
  const s = setup(t);
  const key = `ghp_${'a1B2'.repeat(9)}`;
  const pem = ['-----BEGIN RSA PRIVATE KEY-----', ...Array.from({ length: 20 }, (_, i) => `MIIsecret${i}line`), '-----END RSA PRIVATE KEY-----'].join('\n');
  writeFileSync(join(s.root, 'conf.yml'), `name: x\npassword: hunter2hunter2\n${pem}\nlast: line\n${'pad: x\n'.repeat(3000)}`);
  const r = await s.run([
    { type: 'read_slice', path: 'conf.yml', lines: '1-3000' },
    { type: 'read_slice', path: 'conf.yml', lines: '10-12' },
    { type: 'read_slice', path: 'conf.yml', match: 'last: line|hunter' },
    { type: 'exec', argv: [NODE, '-e', `console.log("${key}\\n".repeat(900)); process.exit(1)`] },
    { type: 'exec', argv: [NODE, '-e', 'console.log(process.argv[1])', key] },
    { type: 'read_slice', path: key },
  ], { max_bytes: 4000 });
  for (const text of [r.text, allBytes(join(s.dir, 'store'))]) assert.doesNotMatch(text, /ghp_a1B2|hunter2|MIIsecret/);
  assert.match(r.text, /password: \[REDACTED/);
  assert.match(r.text, /^25\tlast: line$/m, 'line numbers stay true behind a redacted block');
});

test('batch: output is capped, small steps stay whole, and the rest is in the archive', async (t) => {
  const s = setup(t);
  writeFileSync(join(s.root, 'big.ts'), Array.from({ length: 4000 }, (_, i) => `const line${i} = "${'x'.repeat(40)}";`).join('\n'));
  writeFileSync(join(s.root, 't.mjs'), `process.stdout.write(${JSON.stringify(testRun())}); process.exitCode = 1;`);
  const r = await s.run([
    { type: 'read_slice', path: 'big.ts', lines: '1-4000' },
    { type: 'read_slice', path: 'src/a.ts', lines: '1-5' },
    { type: 'exec', argv: [NODE, 't.mjs'] },
    { type: 'exec', argv: [NODE, '-e', 'for (let i = 0; i < 90; i++) console.log(i === 50 ? "Error: buried" : "line " + i + " " + "y".repeat(30))'] },
  ], { max_bytes: 4000 });
  assert.ok(byteLen(r.text) <= 4000, `${byteLen(r.text)} bytes`);
  assert.match(r.text, /5\texport const a4 = 4;/, 'the small step is untouched');
  assert.match(r.text, /expected 0\.82 to be close to 0\.5|Error: buried/);
  const id = /more lines, all in (fl_[a-f0-9]{12})/.exec(r.text)![1]!;
  assert.match(s.store.getArchive(id)!, /line3999/);
  // File content is only ever cut at the end: no hole that could be mistaken for the real file.
  const shown = r.text.split(/^#\d+ /m)[1]!.split('\n').slice(1).filter((l) => /^\d+\t/.test(l)).map((l) => Number.parseInt(l, 10));
  assert.deepEqual(shown, shown.map((_, i) => i + 1));
  for (const n of [1000, 1500]) assert.ok(byteLen((await s.run(Array.from({ length: 40 }, () => ({ type: 'read_slice', path: 'big.ts' })), { max_bytes: n })).text) <= n);
});

test('batch: without a writable store nothing is cut or lost', async (t) => {
  const s = setup(t);
  writeFileSync(join(s.dir, 'blocked'), '');
  const r = await runBatch(parseSpec(JSON.stringify({ max_bytes: 1000, steps: [{ type: 'read_slice', path: 'src/a.ts', lines: '1-300' }, { type: 'exec', argv: [NODE, '-e', 'console.log("z".repeat(6000))'] }] })), { root: s.root, cfg: cfg(), store: new Store(join(s.dir, 'blocked')), recall });
  assert.equal(r.failed, 0);
  assert.match(r.text, /a299 = 299/);
  assert.match(r.text, /z{6000}/);
});

test('batch: "no match" is an answer; a failure is named in the header for the hook', async (t) => {
  const s = setup(t);
  assert.equal((await s.run([{ type: 'exec', argv: ['git', 'grep', '--no-index', 'nothing-like-this', 'src/a.ts'] }])).failed, 0);
  const program = 'console.error("TypeError: boom is not a function at all"); process.exit(2)';
  const r = await s.run([{ type: 'read_slice', path: 'missing' }, { type: 'exec', argv: [NODE, '-e', program] }]);
  const h = parseBatchHeader(r.text)!;
  assert.equal(h.failed, true);
  const signature = commandSignature(`${NODE} -e ${program}`);
  assert.equal(h.hash, errorHash('TypeError: boom is not a function at all', signature), 'same hash as when run directly');
  assert.equal(h.signature, signature.slice(0, 140));
  assert.deepEqual(parseBatchHeader('[FoldLens batch] 2 steps, 0 failed\n#1'), { failed: false });
  assert.equal(parseBatchHeader('x\n[FoldLens batch] 2 steps, 1 failed'), null);
});

test('batch: binary, long lines, special files', async (t) => {
  const s = setup(t);
  writeFileSync(join(s.root, 'bin'), Buffer.from([1, 0, 2, 10, 3]));
  writeFileSync(join(s.root, 'min.js'), `var a=1;${'x'.repeat(5000)}END`);
  writeFileSync(join(s.root, 'empty'), '');
  linkSync(join(s.root, 'src/a.ts'), join(s.root, 'hard.ts'));
  const fifo = process.platform !== 'win32' && spawnSync('mkfifo', [join(s.root, 'fifo')]).status === 0;
  const r = await s.run([{ type: 'read_slice', path: 'bin' }, { type: 'stat_summary', paths: ['bin', 'empty', 'hard.ts'] }, { type: 'read_slice', path: 'min.js' }, { type: 'read_slice', path: 'empty' }, ...(fifo ? [{ type: 'read_slice', path: 'fifo' }] : [])]);
  assert.match(r.text, /binary file: use stat_summary/);
  assert.match(r.text, /bin: binary, 5 bytes.*\nempty: 0 lines, 0 bytes.*\nhard\.ts: 300 lines/);
  const id = /all in (fl_[a-f0-9]{12})/.exec(r.text)![1]!;
  assert.ok(s.store.getArchive(id)!.endsWith('END'));
  if (fifo) assert.match(r.text, /not a regular file/);
});

test('batch: glob syntax, fair shares, shortening', () => {
  const hit = (glob: string, path: string): boolean => new RegExp(globToRegex(glob), 's').test(path);
  for (const [g, p] of [['*.ts', 'a.ts'], ['**/*.ts', 'a.ts'], ['**/*.ts', 'x/y/a.ts'], ['src/**', 'src/x/a'], ['a.{ts,js}', 'a.js'], ['[ab].ts', 'b.ts'], ['[!a].ts', 'b.ts'], ['?.ts', 'a.ts'], ['a+(b).ts', 'a+(b).ts'], ['$x^.ts', '$x^.ts']] as const) assert.ok(hit(g, p), `${g} ${p}`);
  for (const [g, p] of [['*.ts', 'x/a.ts'], ['*.ts', 'a.tsx'], ['a.ts', 'abts'], ['[!a].ts', 'a.ts'], ['src/*', 'src/x/a'], ['?', '/']] as const) assert.ok(!hit(g, p), `${g} ${p}`);
  assert.equal(fairShare([10, 10, 1000], 320), 300);
  assert.equal(fairShare([10, 20], 100), Number.MAX_SAFE_INTEGER);
  const body = Array.from({ length: 200 }, (_, i) => (i === 100 ? 'fatal: middle' : `row ${i}`)).join('\n');
  const cut = shorten(body, 600, 'output', 'ID');
  assert.ok(byteLen(cut) <= 600);
  for (const x of ['row 0', 'fatal: middle', 'row 199', 'all in ID']) assert.ok(cut.includes(x), x);
});

test('batch: the time limit covers hashing and walking, not only programs', async (t) => {
  const s = setup(t);
  const late = statSummary(s.root, { type: 'stat_summary', paths: ['src/a.ts'] }, Date.now() - 1);
  assert.ok(late.failed);
  assert.match(late.body, /time for this batch/);
  assert.throws(() => globCount(s.root, { type: 'glob_count', pattern: '**' }, Date.now() - 1), /time for this batch/);
  const r = await s.run([{ type: 'exec', argv: [NODE, '-e', 'setInterval(()=>{},1e3)'] }, { type: 'stat_summary', paths: ['src/a.ts'] }, { type: 'glob_count', pattern: '**' }, { type: 'read_slice', path: 'src/a.ts' }], { timeout_s: 1 });
  assert.equal(r.failed, 4);
  assert.equal(r.text.match(/skipped: the time for this batch/g)!.length, 3);
});

test('batch: a glob that could not look everywhere says so', async (t) => {
  const s = setup(t);
  const r = await s.run([{ type: 'glob_count', pattern: '*', path: 'src/a.ts' }]);
  assert.equal(r.failed, 1);
  assert.match(r.text, /not a folder/);
  if (process.getuid?.() === 0) return; // Permissions do not stop root.
  const deep = join(s.root, 'src/deep');
  const windows = process.platform === 'win32';
  // Mode bits mean nothing on Windows: deny "list folder" to everyone instead.
  if (windows) assert.equal(spawnSync('icacls', [deep, '/deny', '*S-1-1-0:(RD)']).status, 0);
  else chmodSync(deep, 0);
  const part = await s.run([{ type: 'glob_count', pattern: '**/*.ts' }]);
  if (windows) spawnSync('icacls', [deep, '/remove:d', '*S-1-1-0']);
  else chmodSync(deep, 0o755);
  assert.match(part.text, /1 files \(incomplete: 1 folder could not be read\)/);
});

test('batch: a step that works again closes its dead end, whatever its type', async (t) => {
  const s = setup(t);
  const now = Date.now();
  const steps = [{ type: 'read_slice', path: 'src/a.ts' }, { type: 'stat_summary', paths: ['src/a.ts', 'src'] }, { type: 'glob_count', pattern: '**/*.ts' }, { type: 'exec', argv: [NODE, '-e', '1 < 2'] }];
  for (const signature of ['read_slice src/a.ts', 'stat_summary src/a.ts src', 'glob_count **/*.ts', `${NODE.replace(/\d+/g, '#')} -e # #`]) s.store.putDeadEnd({ signature, errorHash: 'ab12ab12ab12', attempts: 3, shortNote: '', firstTurn: 1, lastTurn: 3, firstSeen: now, lastSeen: now, session: 's' });
  assert.equal((await s.run(steps)).failed, 0);
  assert.deepEqual(s.store.deadEnds().filter((d) => d.fixed === undefined).map((d) => d.signature), []);
});
