import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, loadConfig } from '../core/config.ts';
import { VERSION } from '../core/version.ts';
import { planFold } from '../folders/index.ts';
import { blenderLog } from '../bench/fixtures.ts';
import { DROPIN_FILE } from '../store/paths.ts';
import { loadSqlite } from '../store/search.ts';
import { Store } from '../store/store.ts';

export interface Check {
  status: 'ok' | 'warn' | 'fail';
  name: string;
  detail: string;
}

const median = (xs: number[]): number => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)]!;

export async function doctor(projectDir: string, bundlePath: string | null): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (status: Check['status'], name: string, detail: string): void => void checks.push({ status, name, detail });

  const major = Number(process.versions.node.split('.')[0]);
  add(major >= 20 ? 'ok' : 'fail', 'Node.js', `${process.versions.node}${major >= 20 ? '' : ' (20 or newer required)'}`);
  add((await loadSqlite()) ? 'ok' : 'warn', 'Search', (await loadSqlite()) ? 'node:sqlite with FTS5' : 'no SQLite FTS5; built-in scan is used instead');

  const tmp = mkdtempSync(join(tmpdir(), 'foldlens-doctor-'));
  try {
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    const probe = new Store(tmp);
    const id = probe.putArchive(`token ${secret}\n`, { folder: 'generic', s: 'doctor' });
    const stored = probe.getArchive(id) ?? '';
    add(stored !== '' && !stored.includes(secret) ? 'ok' : 'fail', 'Archive', 'write, read back, secret redacted');

    const log = blenderLog();
    const times = Array.from({ length: 7 }, () => {
      const t = performance.now();
      planFold({ text: log, signature: 'doctor', command: 'blender -b', nativeBytes: log.length, recall: String }, DEFAULTS);
      return performance.now() - t;
    });
    const fold = median(times);
    add(fold < 50 ? 'ok' : 'warn', 'Fold time', `${fold.toFixed(1)}ms for a ${(log.length / 1024).toFixed(0)}KB log`);

    if (bundlePath) {
      const event = JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 'doctor', cwd: tmp, tool_name: 'Bash', tool_input: { command: 'blender -b' }, tool_response: { stdout: log.slice(0, 28_000), stderr: '', interrupted: false, isImage: false } });
      const env = { ...process.env, FOLDLENS_HOME: join(tmp, 'home'), CLAUDE_PROJECT_DIR: tmp };
      const run = (input: string) => {
        const t = performance.now();
        const r = spawnSync(process.execPath, [bundlePath, 'hook'], { input, env, encoding: 'utf8', timeout: 10_000, windowsHide: true });
        return { ms: performance.now() - t, status: r.status, out: r.stdout };
      };
      const runs = Array.from({ length: 5 }, () => run(event));
      const ms = median(runs.map((r) => r.ms));
      const folded = runs[0]!.out.includes('updatedToolOutput');
      add(folded ? (ms < 400 ? 'ok' : 'warn') : 'fail', 'Hook', folded ? `${ms.toFixed(0)}ms per call including Node start-up` : 'did not fold the probe output');
      const bad = run('{"not": "a hook"');
      add(bad.status === 0 && bad.out === '' ? 'ok' : 'fail', 'Fail-open', 'malformed input passes through with exit 0');
    } else add('warn', 'Hook', 'not checked: run "npm run build" first');
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }

  const { problems } = loadConfig(projectDir);
  add(problems.length ? 'warn' : 'ok', 'Config', problems.join('; ') || 'valid (or defaults)');

  const settingsPath = join(projectDir, '.claude/settings.json');
  const dropIn = join(projectDir, DROPIN_FILE);
  let settings = '';
  try {
    settings = existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : '';
    if (settings.trim()) JSON.parse(settings);
  } catch {
    add('fail', 'settings.json', 'not valid JSON: Claude Code ignores every hook in it');
  }
  const wired = settings.includes(DROPIN_FILE);
  if (existsSync(dropIn) && wired) {
    const version = /FoldLens ([\w.-]+) \|/.exec(readFileSync(dropIn, 'utf8').slice(0, 300))?.[1];
    add(version === VERSION ? 'ok' : 'warn', 'Cloud drop-in', version === VERSION ? `installed (${VERSION})` : `version ${version ?? '?'} differs from ${VERSION}: run init-cloud again`);
    if (!settings.includes('PowerShell')) add('warn', 'PowerShell', 'the hooks do not cover the PowerShell tool, the usual shell on Windows: run init-cloud again');
  } else if (existsSync(dropIn) !== wired) add('fail', 'Cloud drop-in', wired ? `settings.json points to ${DROPIN_FILE}, which is missing` : `${DROPIN_FILE} exists but settings.json does not use it: run init-cloud`);
  else add('ok', 'Cloud drop-in', 'not installed in this repo (optional: foldlens init-cloud)');
  return checks;
}
