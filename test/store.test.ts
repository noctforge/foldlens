import assert from 'node:assert/strict';
import { mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseRange, readArchive, searchArchives } from '../src/cli/recall.ts';
import { redact } from '../src/core/redact.ts';
import { guardLevel } from '../src/folders/guard.ts';
import { foldAndArchive } from '../src/folders/index.ts';
import { safeSessionId } from '../src/store/paths.ts';
import { search } from '../src/store/search.ts';
import { Store } from '../src/store/store.ts';
import { allBytes, cfg, linkFile, project, recall, tempDir } from './helpers.ts';

const SECRETS: Record<string, string> = {
  anthropic: `sk-ant-api03-${'Ab1_'.repeat(20)}`,
  openai: `sk-proj-${'Xy9z'.repeat(10)}`,
  github: `ghp_${'a1B2'.repeat(9)}`,
  aws: 'AKIAIOSFODNN7EXAMPLE',
  slack: 'xoxb-1234567890-abcdefghij',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9P',
};
const PEM = `-----BEGIN RSA PRIVATE KEY-----\n${'MIIEowIBAAKCAQEA7bq\n'.repeat(12)}-----END RSA PRIVATE KEY-----`;

const dirty = (): string =>
  [
    ...Object.values(SECRETS).map((s, i) => `line ${i} uses ${s} here`),
    'curl -H "Authorization: Bearer abcdef0123456789abcdef"',
    'DATABASE_PASSWORD=hunter2hunter2',
    'export API_KEY="quoted value 123"',
    '{"password": "json-secret-1", "client_secret":"json-secret-2"}',
    'postgres://admin:urlsecret@db.local/app',
    'db_password: yaml-secret-9',
    PEM,
  ].join('\n');
const LEAKS = [...Object.values(SECRETS), 'abcdef0123456789abcdef', 'hunter2hunter2', 'quoted value 123', 'json-secret', 'urlsecret', 'yaml-secret-9', 'MIIEowIBAAKCAQEA7bq'];

test('redactor removes every supported secret and leaves ordinary text alone', () => {
  const clean = redact(dirty());
  for (const s of LEAKS) assert.ok(!clean.includes(s), `leaked ${s}`);
  for (const s of ['const token = getToken();', 'tokens: 1234', 'MAX_TOKENS=4', 'http://localhost:3000/a@b', 'v 1.0 2.0 3.0', 'password: string', 'commit 0571788abc']) assert.equal(redact(s), s);
  assert.equal(redact(clean), clean, 'redaction is idempotent');
});

test('redactor keeps up with hostile input', () => {
  const t = performance.now();
  for (const s of ['-----BEGIN PRIVATE KEY-----'.repeat(5000), `eyJ${'a'.repeat(200_000)}`, `API_KEY${'_'.repeat(200_000)}=`, `"password":"${'\\'.repeat(100_000)}`, 'a://'.repeat(50_000), 'x'.repeat(1_000_000)]) redact(s);
  assert.ok(performance.now() - t < 3000, `took ${performance.now() - t}ms`);
});

test('no secret reaches disk: archive bytes, journals, signatures', (t) => {
  const p = project(t);
  const noise = Array.from({ length: 300 }, (_, i) => `[${i}/300] Compiling chunk ${i}`).join('\n');
  const out = p.bash(`API_TOKEN=${SECRETS['github']} deploy --key ${SECRETS['anthropic']}`, `${noise}\n${dirty()}\n${noise}`);
  assert.ok(out.updatedToolOutput, 'was folded and archived');
  p.fail(`curl -H "Authorization: Bearer ${SECRETS['jwt']}" https://x`, `Exit code 1\nError: bad ${SECRETS['slack']}`);
  p.store.addNote(`remember ${SECRETS['openai']}`);
  const bytes = allBytes(p.store.dir);
  assert.ok(bytes.includes('[REDACTED:'));
  for (const s of LEAKS) assert.ok(!bytes.includes(s), `leaked ${s}`);
  for (const s of LEAKS) assert.ok(!JSON.stringify(out).includes(s), `fold shows ${s}`);
});

test('archive round-trips byte for byte and is content addressed', (t) => {
  const store = new Store(tempDir(t));
  const text = 'строка\t"quotes" $(id) `x`\r\n\u0000end\n';
  const id = store.putArchive(text, { folder: 'generic', s: 's' });
  assert.match(id, /^fl_[a-f0-9]{12}$/);
  assert.equal(store.getArchive(id), text);
  assert.equal(store.putArchive(text, { folder: 'generic', s: 's' }), id);
  assert.equal(store.archiveFiles().length, 1);
  if (process.platform !== 'win32') assert.equal(statSync(join(store.dir, 'archive', `${id}.txt`)).mode & 0o077, 0);
});

test('malformed ids and traversal are rejected', (t) => {
  const store = new Store(tempDir(t));
  for (const id of ['../../etc/passwd', 'fl_../../../etc', 'fl_ABCDEF123456', 'fl_12345', 'fl_0123456789ab/..', 'fl_0123456789ab\n', '', 'fl_0123456789ab.txt', '%2e%2e']) {
    assert.throws(() => store.getArchive(id), /invalid archive id/, id);
    assert.throws(() => readArchive(store, id, {}), /invalid archive id/, id);
  }
  assert.throws(() => readArchive(store, 'fl_0123456789ab', {}), /not in this project/);
  for (const s of ['../../x', '/etc/passwd', 'a/b', '..', '', null, 'a'.repeat(300)]) assert.match(safeSessionId(s), /^s-[a-f0-9]{12}$/);
});

test('an archive entry swapped for a symlink is not followed', (t) => {
  const dir = tempDir(t);
  const store = new Store(join(dir, 'store'));
  store.putArchive('real', { folder: 'generic', s: 's' });
  writeFileSync(join(dir, 'outside'), 'secret');
  if (!linkFile(t, join(dir, 'outside'), join(store.dir, 'archive', 'fl_aaaaaaaaaaaa.txt'))) return;
  assert.equal(store.getArchive('fl_aaaaaaaaaaaa'), null);
});

for (const mode of ['fts5', 'scan'] as const) {
  test(`search (${mode}): ranks, limits to an id, survives query syntax`, async (t) => {
    if (mode === 'scan') {
      process.env['FOLDLENS_NO_SQLITE'] = '1';
      t.after(() => delete process.env['FOLDLENS_NO_SQLITE']);
    }
    const store = new Store(tempDir(t));
    const a = store.putArchive(`${'filler line\n'.repeat(100)}shader iorLevel undeclared\n${'filler line\n'.repeat(50)}`, { folder: 'generic', s: 'a' });
    const b = store.putArchive(`${'other text\n'.repeat(60)}shader compiled\n`, { folder: 'generic', s: 'b' });
    const r = await search(store, 'shader iorLevel');
    assert.equal(r.engine, mode);
    assert.equal(r.hits[0]?.id, a);
    assert.deepEqual(r.hits[0]?.lines, ['101: shader iorLevel undeclared']);
    assert.equal((await search(store, 'shader', { id: b })).hits[0]?.id, b);
    for (const q of ['" OR 1=1 --', 'NEAR(a b)', '*', "'; DROP TABLE chunks;--", '$(id)', '']) await search(store, q);
    assert.equal((await search(store, 'iorLevel')).hits.length, 1);
  });
}

test('recall: ranges, grep, paging hints and long single lines', async (t) => {
  const store = new Store(tempDir(t));
  const id = store.putArchive(Array.from({ length: 500 }, (_, i) => `row ${i + 1}`).join('\n'), { folder: 'generic', s: 's' });
  const page = readArchive(store, id, { lines: '10-12' });
  assert.ok(page.includes('row 10\nrow 11\nrow 12') && page.includes('next: 13-132'));
  assert.ok(readArchive(store, id, { grep: 'ROW 499' }).includes('499: row 499'));
  assert.throws(() => parseRange('5; rm -rf /', 10), /lines must look like/);
  assert.throws(() => parseRange('40-50', 10), /only|empty/);

  const one = store.putArchive(JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ id: i, job: `render-${i}` }))), { folder: 'json', s: 'j' });
  assert.ok(readArchive(store, one, { grep: 'render-1777' }).includes('render-1777'));
  assert.ok((await searchArchives(store, '1777', { id: one })).includes('1777'));
  assert.ok(readArchive(store, one, {}).length < 13_000);
});

test('anti-retry guard: relaxes, then stops folding a signature that keeps being expanded', (t) => {
  const store = new Store(tempDir(t));
  const c = cfg();
  const make = (i: number, n = 200): string => `run ${i}\n${Array.from({ length: n }, (_, k) => `[${k}/${n}] Compiling chunk ${k}`).join('\n')}`;
  const run = (i: number, signature = 'npm run build', n = 200) => foldAndArchive({ text: make(i, n), signature, command: 'npm run build', nativeBytes: make(i, n).length, recall }, c, store);
  const ids = [0, 1, 2, 3].map((i) => run(i)!.id);
  assert.equal(guardLevel(store.guardEvents(), 'npm run build', c).level, 'normal');

  // Paging through one archive counts once.
  for (let i = 0; i < 5; i++) readArchive(store, ids[0]!, { lines: `${i + 1}-${i + 2}` });
  assert.equal(guardLevel(store.guardEvents(), 'npm run build', c).rate, 0.25);

  readArchive(store, ids[1]!, {});
  assert.equal(guardLevel(store.guardEvents(), 'npm run build', c).level, 'relaxed');
  assert.equal(run(10), null, 'a 5KB output now passes through');
  assert.ok(run(11, 'npm run build', 1000), 'a 25KB output is still worth folding');
  assert.ok(run(12, 'cargo build'), 'other signatures are unaffected');

  for (const id of store.guardEvents().filter((g) => g.e === 'fold').map((g) => g.id)) store.recordExpand(id);
  assert.equal(run(13, 'npm run build', 1000), null, 'folding is off');
});

test('prune removes only old data; purge removes the store', (t) => {
  const dir = tempDir(t);
  const store = new Store(join(dir, 'store'));
  const old = store.putArchive('old', { folder: 'generic', s: 's' });
  const fresh = store.putArchive('fresh', { folder: 'generic', s: 's' });
  const past = new Date(Date.now() - 40 * 86_400_000);
  utimesSync(join(store.dir, 'archive', `${old}.txt`), past, past);
  assert.equal(store.prune(30), 1);
  assert.equal(store.getArchive(old), null);
  assert.equal(store.getArchive(fresh), 'fresh');
  mkdirSync(join(dir, 'keep'));
  store.purge();
  assert.equal(store.archiveFiles().length, 0);
  assert.ok(statSync(join(dir, 'keep')).isDirectory());
});

test('a torn journal line does not lose the rest', (t) => {
  const store = new Store(tempDir(t));
  store.appendEvent('s1', { e: 'compact', t: 1 });
  writeFileSync(join(store.dir, 'sessions', 's1.jsonl'), '{"e":"compact","t":1}\n{"e":"tool","t":2,"n"\n{"e":"compact","t":3}\n');
  assert.deepEqual(store.events('s1').map((e) => e.t), [1, 3]);
});
