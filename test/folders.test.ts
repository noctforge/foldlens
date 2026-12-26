import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiJson, blenderLog, gltfScene, objMesh, smallOutput, testRun } from '../src/bench/fixtures.ts';
import { looksFailed, errorHash, isErrorLine } from '../src/core/text.ts';
import { fold } from './helpers.ts';

const has = (text: string | undefined, ...parts: string[]): void => {
  for (const p of parts) assert.ok(text?.includes(p), `missing ${JSON.stringify(p)} in:\n${text}`);
};
const repeat = (n: number, f: (i: number) => string): string => Array.from({ length: n }, (_, i) => f(i)).join('\n');

test('test-runner: vitest keeps the failure and summary, drops passes', () => {
  const f = fold(testRun(), { command: 'npm test' });
  assert.equal(f?.folder, 'test-runner');
  has(f?.text, 'handles case 287', 'expected 0.82 to be close to 0.5', '- Expected: 0.5', '1 failed | 599 passed (600)');
  assert.ok(!f!.text.includes('handles case 100'));
  assert.ok(f!.bytes < 1200);
});

const RUNNERS: Record<string, { text: string; keep: string[]; gone: string }> = {
  pytest: {
    text: `===== test session starts =====\n${repeat(200, (i) => `tests/test_a.py::test_${i} ${i === 90 ? 'FAILED' : 'PASSED'} [ 1%]`)}\n===== FAILURES =====\n>       assert x == 4\nE       assert 3 == 4\ntests/test_a.py:22: AssertionError\n===== 1 failed, 199 passed in 2.31s =====`,
    keep: ['test_90 FAILED', 'E       assert 3 == 4', '1 failed, 199 passed'],
    gone: 'test_12 PASSED',
  },
  mocha: {
    text: `  Suite A\n${repeat(150, (i) => `    ✔ case number ${i} works fine (${i}ms)`)}\n    1) breaks on zero\n\n  150 passing (2s)\n  1 failing\n\n  1) Suite A\n       breaks on zero:\n     TypeError: Cannot read properties of undefined\n      at Context.<anonymous> (test/b.js:10:3)`,
    keep: ['1) breaks on zero', 'TypeError: Cannot read', 'test/b.js:10:3', '1 failing'],
    gone: 'case number 40',
  },
  'go test': {
    text: `${repeat(150, (i) => `=== RUN   TestThing${i}\n--- PASS: TestThing${i} (0.00s)`)}\n=== RUN   TestBad\n    thing_test.go:14: got 3, want 4\n--- FAIL: TestBad (0.00s)\nFAIL\nFAIL\texample.com/pkg\t0.012s`,
    keep: ['thing_test.go:14: got 3, want 4', '--- FAIL: TestBad', 'FAIL\texample.com/pkg'],
    gone: 'TestThing40',
  },
  'cargo test': {
    text: `running 200 tests\n${repeat(200, (i) => `test module::case_${i} ... ${i === 7 ? 'FAILED' : 'ok'}`)}\n\nfailures:\n\n---- module::case_7 stdout ----\nthread 'module::case_7' panicked at src/lib.rs:9:5:\nassertion \`left == right\` failed\n  left: 3\n right: 4\n\ntest result: FAILED. 199 passed; 1 failed; 0 ignored`,
    keep: ['case_7 ... FAILED', 'src/lib.rs:9:5', ' right: 4', 'test result: FAILED'],
    gone: 'case_100 ... ok',
  },
  rspec: {
    text: `${'.'.repeat(400)}F${'.'.repeat(400)}\n${repeat(150, (i) => `  ✓ renders ${i} as expected`)}\n\nFailures:\n\n  1) Widget renders\n     Failure/Error: expect(a).to eq(b)\n       expected: 4\n            got: 3\n     # ./spec/widget_spec.rb:12\n\n151 examples, 1 failure`,
    keep: ['Failure/Error: expect(a).to eq(b)', 'got: 3', 'widget_spec.rb:12', '151 examples, 1 failure'],
    gone: 'renders 40 as',
  },
};
for (const [name, { text, keep, gone }] of Object.entries(RUNNERS)) {
  test(`test-runner: ${name}`, () => {
    const f = fold(text, { command: name });
    assert.equal(f?.folder, 'test-runner');
    has(f?.text, ...keep);
    assert.ok(!f!.text.includes(gone));
  });
}

test('test-runner: every failure survives, however many there are', () => {
  const text = repeat(400, (i) => (i % 40 === 3 ? ` × suite > fails ${i}\n   → reason ${i}` : ` ✓ suite > passes ${i} with a long name`));
  const f = fold(`${text}\n Tests  10 failed | 390 passed (400)`, { command: 'vitest' });
  for (let i = 3; i < 400; i += 40) has(f?.text, `fails ${i}\n`, `reason ${i}`);
});

test('build-log: Blender render keeps both buried errors', () => {
  const log = blenderLog();
  assert.ok(log.split('\n').length > 3000);
  const f = fold(log, { command: 'blender -b hero.blend -a' });
  assert.equal(f?.folder, 'build-log');
  has(f?.text, 'undefined variable "iorLevel"', 'hull_normal_4k.exr', 'Blender quit');
  assert.ok(f!.bytes < 2000);
});

test('build-log: progress overwritten with carriage returns keeps an overwritten error', () => {
  const text = `${repeat(100, (i) => `\r${i}% building modules ${'#'.repeat(i / 4)}`)}\rERROR in ./src/a.ts not resolved\r100% done\n${repeat(80, (i) => `[${i}/80] Compiling chunk ${i}`)}`;
  has(fold(text, { command: 'webpack' })?.text, 'ERROR in ./src/a.ts not resolved', '100% done');
});

test('build-log: same compiler error in many places keeps every location', () => {
  const f = fold(repeat(60, (i) => `src/f${i}.ts(${i + 1},3): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.`), { command: 'npx tsc' });
  for (let i = 0; i < 60; i++) has(f?.text, `src/f${i}.ts(${i + 1},3)`);
});

test('build-log: repo frames stay, vendor frames go', () => {
  const text = `${repeat(60, (i) => `[${i}/60] Compiling module ${i} of the application bundle`)}\nTypeError: x is not a function\n    at build (/repo/src/build.ts:10:3)\n${repeat(40, (i) => `    at run (/repo/node_modules/pkg/index.js:${i}:1)`)}`;
  const f = fold(text, { command: 'npm run build' });
  has(f?.text, 'TypeError: x is not a function', '/repo/src/build.ts:10:3');
  assert.ok(!f!.text.includes('node_modules/pkg'));
});

test('server-log: deduplicates templates and keeps every kind of anomaly', () => {
  const access = repeat(300, (i) => `10.0.0.${i % 9} - - [14/Nov/2026:22:10:01 +0000] "GET /api/items/${i} HTTP/1.1" ${i === 200 ? 502 : 200} ${1000 + i}`);
  const f = fold(`${access}\n2026-11-14T22:59:01Z ERROR upstream timed out id=8812\n2026-11-14T22:59:02Z WARN pool is almost full`, { command: 'cat access.log' });
  assert.equal(f?.folder, 'server-log');
  has(f?.text, '" 502 1200', 'ERROR upstream timed out', 'WARN pool is almost full', '×299', '5xx ×1');
});

test('server-log: JSON lines with numeric and named levels', () => {
  const f = fold(repeat(200, (i) => JSON.stringify(i === 77 ? { level: 50, msg: 'db connection lost', time: i } : { level: 30, msg: `request ${i} completed`, time: i })), { command: './serve' });
  assert.equal(f?.folder, 'server-log');
  has(f?.text, 'db connection lost', '×199');
});

test('geometry: OBJ keeps counts, bounds, structure and anomalies', () => {
  const f = fold(objMesh(), { command: 'cat hero.obj' });
  assert.equal(f?.folder, 'geometry-asset');
  has(f?.text, '617 vertices', '1176 faces', 'bounds: min(-1.304 0', 'HullPaint, Glass', 'non-finite vertex: v nan 0.500 0.250');
});

test('geometry: OBJ face indices are checked', () => {
  const f = fold(`${repeat(400, (i) => `v ${i} 0.123456 1.5`)}\nf 1 2 3\nf 1 2 999\nf 4 4 5\nf -1 -2 -3\n`, { command: 'cat a.obj' });
  has(f?.text, 'face index 999 out of range (1..400)', 'degenerate face 4 4 5', 'anomalies (2)');
});

test('geometry: ASCII STL, PLY, SVG and glTF', () => {
  const stl = `solid hull\n${repeat(80, (i) => ` facet normal 0 0 1\n  outer loop\n   vertex 0 0 ${i}\n   vertex 1 0 ${i}\n   vertex 0 1 ${i}\n  endloop\n endfacet`)}\nendsolid hull`;
  has(fold(stl)?.text, '80 facets', 'max(1 1 79)');

  const ply = `ply\nformat ascii 1.0\nelement vertex 400\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n${repeat(400, (i) => `${i}.5 0.25 0.75`)}\n`;
  has(fold(ply)?.text, 'element vertex 400', 'max(399.5 0.25 0.75)', '400 data rows, header declares 401');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600">\n${repeat(60, (i) => `<path id="p${i}" fill="#ff8800" d="M0 0 ${'L10.5 20.25 '.repeat(20)}"/>`)}\n</svg>`;
  has(fold(svg)?.text, 'viewBox="0 0 800 600"', 'path×60', '#ff8800', 'p0, p1');

  const gltf = fold(gltfScene());
  assert.equal(gltf?.folder, 'geometry-asset');
  has(gltf?.text, '12606 vertices', 'nodes 200', 'Hull, Wing, Canopy', 'mesh 2: material 7 missing');
});

test('json: schema, head 3, tail 1, counts and anomalies', () => {
  const f = fold(apiJson());
  assert.equal(f?.folder, 'json');
  has(f?.text, 'array of 800', 'id: int 1..800', 'status? (799/800)', '[411] rare status', '[640] unusual shape', '[0]', '[1]', '[2]', '[799]');
  assert.ok(!f!.text.includes('[3] {'));
});

test('json: envelopes are unwrapped and __proto__ is harmless', () => {
  const text = `{"ok":true,"next":"abc","data":${JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: i, user: { name: `n${i}`, tags: ['a'] } })))},"__proto__":{"polluted":1}}`;
  const f = fold(text);
  has(f?.text, 'data: array of 200', 'user.name: string', 'root object, 4 keys: ok, next, data');
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
});

test('git-diff: giant diffs become stats plus focused hunks, small ones are untouched', () => {
  const file = (name: string, n: number): string => `diff --git a/${name} b/${name}\nindex 1..2 100644\n--- a/${name}\n+++ b/${name}\n@@ -1,${n} +1,${n} @@ fn()\n${repeat(n, (i) => `+const line${i} = "${name} ${i}";`)}`;
  const f = fold(`${file('src/a.ts', 200)}\n${file('package-lock.json', 500)}\n`, { command: 'git diff' });
  assert.equal(f?.folder, 'git-diff');
  has(f?.text, '2 files changed, +700 -0', 'src/a.ts +200', 'package-lock.json +500', '@@ -1,200 +1,200 @@ fn()', 'line0 =');
  assert.ok(!f!.text.includes('package-lock.json 3"'));
  assert.equal(fold(file('src/a.ts', 20), { command: 'git diff' }), null);
});

test('generic: head, tail and errors in between', () => {
  const f = fold(repeat(500, (i) => (i === 250 ? 'worker 3 failed: disk quota exceeded' : `plain text line ${i} ${'abcdefgh'[i % 8]}`)), { command: './tool' });
  assert.equal(f?.folder, 'generic');
  has(f?.text, 'plain text line 0', 'plain text line 499', 'L251: worker 3 failed');
});

test('gate: small outputs and outputs that do not shrink pass through', () => {
  assert.equal(fold(smallOutput()), null);
  assert.equal(fold('x'.repeat(4095)), null);
  assert.equal(fold(repeat(64, (i) => `unique ${'qwertyuiop'.slice(i % 10)} content ${'word '.repeat(12)}${i}`)), null);
});

test('source code and targeted selections are never folded', () => {
  const code = repeat(400, (i) => `export function part${i}(x: number): number { return x * ${i}; }`);
  assert.equal(fold(code, { command: 'cat src/app.ts' }), null);
  assert.equal(fold(code, { command: "sed -n '1,400p' src/app.ts" }), null);
  assert.equal(fold(code, { command: 'cd /x && rg "part" src' }), null);
});

test('persisted outputs are replaced only when cheaper than the native preview or when they show a problem', () => {
  const quiet = repeat(3000, (i) => `${'abcdefghij'.slice(i % 9)} ordinary ${i} ${'text '.repeat(6)}`);
  assert.equal(fold(quiet, { command: './tool', persisted: true, nativeBytes: 2300 }), null);
  assert.ok(fold(quiet.replace('ordinary 1500', 'fatal: boom'), { command: './tool', persisted: true, nativeBytes: 2300 }));
});

test('a folded result is never folded again', () => {
  const once = fold(blenderLog(), { command: 'blender' })!;
  assert.equal(fold(once.text.padEnd(9000, '\nmore'), { command: 'blender' }), null);
});

test('error detection: words in names and zero counts are not errors', () => {
  for (const l of ['0 errors, 3 files', 'Compiled with no errors', 'src/errorHandler.ts 2KB', 'failures: 0']) assert.equal(isErrorLine(l), false, l);
  for (const l of ['TypeError: x', 'error TS2345: y', 'npm ERR! code 1', 'Segmentation fault (core dumped)']) assert.equal(isErrorLine(l), true, l);
  assert.equal(looksFailed('Tests  600 passed (600)\n0 failed'), false);
  assert.equal(looksFailed('Tests  1 failed | 599 passed'), true);
});

test('error hash: ignores time and addresses, notices progress', () => {
  const a = errorHash('[22:01:10] Error: render failed after 1210ms at 0x7ffe12 /tmp/a1/x');
  assert.equal(a, errorHash('[23:41:59] Error: render failed after 987ms at 0x81aa01 /tmp/b2/x'));
  assert.notEqual(errorHash('5 failed, 100 passed in 2.1s total run'), errorHash('3 failed, 102 passed in 2.4s total run'));
});
