import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hookSettings } from '../hooks/adapter.ts';
import { DROPIN_DIR, DROPIN_FILE } from '../store/paths.ts';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Ours if any argument points into the drop-in folder. Everything else belongs to the user. */
const isOurs = (hook: unknown): boolean => isObj(hook) && [hook['command'], ...(Array.isArray(hook['args']) ? hook['args'] : [])].some((x) => typeof x === 'string' && x.includes(`${DROPIN_DIR}/`));

/** Keeps every user setting and hook; replaces only earlier FoldLens entries. Idempotent. */
export function mergeSettings(current: unknown): Json {
  if (!isObj(current)) throw new Error('.claude/settings.json must contain a JSON object');
  const hooks = current['hooks'] ?? {};
  if (!isObj(hooks)) throw new Error('"hooks" in .claude/settings.json must be an object');
  const merged: Json = { ...hooks };
  for (const [event, groups] of Object.entries(hookSettings(`\${CLAUDE_PROJECT_DIR}/${DROPIN_FILE}`))) {
    const existing = hooks[event] ?? [];
    if (!Array.isArray(existing)) throw new Error(`"hooks.${event}" in .claude/settings.json must be an array`);
    const kept = existing.flatMap((g: unknown) => {
      if (!isObj(g) || !Array.isArray(g['hooks']) || !g['hooks'].some(isOurs)) return [g];
      const others = g['hooks'].filter((h) => !isOurs(h));
      return others.length ? [{ ...g, hooks: others }] : [];
    });
    merged[event] = [...kept, ...groups];
  }
  return { ...current, hooks: merged };
}

function assertPlain(root: string, rel: string): void {
  // Never write through a symlink that a repository might contain.
  let path = root;
  for (const part of rel.split('/')) {
    path = join(path, part);
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`${rel}: refusing to write through symlink ${path}`);
  }
}

function writeAtomic(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

const isIgnored = (root: string, rel: string): boolean => {
  try {
    execFileSync('git', ['check-ignore', '-q', '--no-index', rel], { cwd: root, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

export interface InitPlan {
  actions: string[];
  warnings: string[];
}

export function initCloud(root: string, bundle: Buffer, dryRun: boolean): InitPlan {
  const settingsRel = '.claude/settings.json';
  for (const rel of [DROPIN_FILE, settingsRel, '.gitignore']) assertPlain(root, rel);

  // Everything is computed before anything is written, so a bad settings file changes nothing.
  const settingsPath = join(root, settingsRel);
  let before = '';
  let current: unknown = {};
  if (existsSync(settingsPath)) {
    before = readFileSync(settingsPath, 'utf8');
    try {
      current = before.trim() === '' ? {} : JSON.parse(before);
    } catch {
      throw new Error(`${settingsRel} is not valid JSON; fix it first (nothing was changed)`);
    }
  }
  const after = `${JSON.stringify(mergeSettings(current), null, 2)}\n`;

  const bundlePath = join(root, DROPIN_FILE);
  const sameBundle = existsSync(bundlePath) && readFileSync(bundlePath).equals(bundle);
  const ignorePath = join(root, '.gitignore');
  const ignore = existsSync(ignorePath) ? readFileSync(ignorePath, 'utf8') : '';
  const hasIgnore = ignore.split(/\r?\n/).some((l) => /^\/?\.foldlens\/?$/.test(l.trim()));

  const actions = [
    `${sameBundle ? 'keep  ' : 'write '} ${DROPIN_FILE} (${(bundle.length / 1024).toFixed(0)}KB, no dependencies)`,
    `${after === before ? 'keep  ' : before ? 'merge ' : 'create'} ${settingsRel}`,
    `${hasIgnore ? 'keep  ' : 'append'} .gitignore (.foldlens/)`,
  ];
  if (!dryRun) {
    if (!sameBundle) {
      writeAtomic(bundlePath, bundle);
      chmodSync(bundlePath, 0o755);
    }
    if (after !== before) writeAtomic(settingsPath, after);
    if (!hasIgnore) writeAtomic(ignorePath, `${ignore}${ignore && !ignore.endsWith('\n') ? '\n' : ''}.foldlens/\n`);
  }
  const warnings = [DROPIN_FILE, settingsRel].filter((rel) => isIgnored(root, rel)).map((rel) => `${rel} is ignored by git, so cloud sessions will not get it: commit it with "git add -f"`);
  return { actions, warnings };
}
