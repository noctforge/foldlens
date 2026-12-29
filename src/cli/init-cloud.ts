import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EXAMPLE } from '../batch/spec.ts';
import { decodeText, decodeUtf8, replaceFile, toLf, WINDOWS, withEolOf } from '../core/platform.ts';
import { findOnWindows } from '../core/program.ts';
import { hookSettings } from '../hooks/adapter.ts';
import { DROPIN_DIR, DROPIN_FILE } from '../store/paths.ts';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Ours if any argument points into the drop-in folder. Everything else belongs to the user. */
const isOurs = (hook: unknown): boolean => isObj(hook) && [hook['command'], ...(Array.isArray(hook['args']) ? hook['args'] : [])].some((x) => typeof x === 'string' && x.replaceAll('\\', '/').includes(`${DROPIN_DIR}/`));

/**
 * Keeps every user setting and hook; replaces only earlier FoldLens entries. Idempotent. The path has
 * forward slashes on every system: the same committed file is read on Windows and in the cloud.
 */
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
  replaceFile(tmp, path);
}

const isIgnored = (root: string, rel: string): boolean => {
  const git = WINDOWS ? findOnWindows('git', root) : 'git';
  if (git === null) return false;
  try {
    execFileSync(git, ['check-ignore', '-q', '--no-index', rel], { cwd: root, stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
};

const BLOCK_START = '<!-- foldlens:start -->';
const BLOCK_END = '<!-- foldlens:end -->';

/** Hooks cannot replace failed output, so Claude has to choose `exec` itself. This tells it when. */
export const CLAUDE_MD_SNIPPET = `${BLOCK_START}
## Noisy commands

Run heavy commands (tests, builds, headless renders) through FoldLens:

    node ${DROPIN_FILE} exec -- npm test

- It keeps every error, folds the noise and returns the command's exit code.
- No shell is involved: for pipes or \`&&\` use \`exec -- bash -c "..."\`. The limit is 10 minutes; for longer runs use \`exec --timeout 3600 -- ...\` as a background command.
- If a result starts with \`[FoldLens fl_...]\`, get missing details with the \`read\` command shown there. Do not run the command again.
- For Blender MCP, query named objects and only required fields; combine the requested edit and a verifier in one call. Print actual changed numbers plus pass/fail, use full scene inspection only when needed. For complex repeated queries, \`node ${DROPIN_FILE} blender-query\` prints the read-only helper.
${BLOCK_END}`;

const HIGH_START = '<!-- foldlens-high:start -->';
const HIGH_END = '<!-- foldlens-high:end -->';

/** Kept short: these lines are part of the context of every turn. */
export const HIGH_MODE_SNIPPET = `${HIGH_START}
## Fewer turns on Opus 5.6 at effort high

Keep Opus 5.6 at effort \`high\` for the whole session: never lower the model or the effort to save quota. Every turn thinks again and re-reads the context, so save turns. FoldLens commands start with \`node ${DROPIN_FILE}\`.

- **Batch first.** Instead of 5 or more Read, Grep or Bash calls in a row, plan the look-ups and send one batch:

\`\`\`bash
node ${DROPIN_FILE} batch <<'EOF'
{"steps":[
 {"type":"read_slice","path":"package.json","lines":"1-60"},
 {"type":"read_slice","path":"README.md","match":"install|usage","ignore_case":true,"context":2},
 {"type":"stat_summary","paths":["package.json","README.md"]},
 {"type":"glob_count","pattern":"src/**/*.ts"},
 {"type":"exec","argv":["git","status","--short"],"timeout_s":30}
]}
EOF
\`\`\`

  In PowerShell, pipe the JSON as a here-string instead: \`@'\`, the JSON, \`'@ | node ${DROPIN_FILE} batch\`, on lines of their own.
- **One call per change.** For Blender MCP, edit and verify named objects/fields in one call. Print a baseline, then changed values plus failed checks. Re-baseline after compaction or uncertainty; avoid repeat scene dumps.
- **Verifier before iteration.** For visual, 3D or complex builds, first write one deterministic script that prints numbers (bounds, counts, error metrics, pass or fail). Change code against those numbers, not by trial and error.
- **Dead ends.** Before a second retry of something that failed, run \`ledger check -- CMD\`. Record a failed approach with \`ledger add --note "why" -- CMD\` and do not repeat it.
- **Handoff.** Before compaction or a new session, run \`handoff --goal "..." --verified "..." --next "..."\`. When continuing earlier work, read \`.foldlens/STATE.md\` first.
- **No overwork.** Work towards the stated goal and stop when it is met. Do not re-run a check that passed unless its inputs changed. No narration between steps.
- **Heavy or failing commands** go through \`exec -- CMD\`; long renders through \`exec --timeout 3600 -- CMD\` as a background command.
${HIGH_END}`;

export const PROBE_FILE = '.claude/agents/fl-probe.md';
const PROBE_MARK = '<!-- generated by foldlens init-cloud -->';

/**
 * No `effort` field: the documented values are low to max, and "inherit" is not one of them. Left
 * out, a subagent on the main model runs at the effort chosen for the session.
 */
export const PROBE_AGENT = `---
name: fl-probe
description: Clean-room probe for one very large, one-off inspection (a huge log, mesh, dump or render output) that would bloat the main context. Give it the paths and the exact question. It returns numbers and file:line facts only.
tools: Bash, Read, Grep, Glob
model: inherit
omitClaudeMd: true
---
${PROBE_MARK}
You inspect one thing and report facts. You have no project instructions: everything you need is in the request.

- Do not edit files and do not fix anything.
- Combine look-ups in one call: \`node ${DROPIN_FILE} batch\` reads a JSON spec from stdin, for example ${EXAMPLE}
- Prefer a short script that computes the answer (counts, bounds, minimum and maximum, first bad line) to reading raw data.
- Answer in at most 25 lines: the result first, then the numbers with file:line, then what you could not determine. Never paste raw dumps.
`;

/** Appends a block, or refreshes an earlier one in place, in the file's own line endings. All other text stays as it was. */
function mergeBlock(current: string, start: string, end: string, lfSnippet: string): string {
  const snippet = withEolOf(current, lfSnippet);
  const eol = withEolOf(current, '\n');
  const from = current.indexOf(start);
  const to = current.indexOf(end, from);
  if (from >= 0 && to >= 0) return current.slice(0, from) + snippet + current.slice(to + end.length);
  if (current.includes(start) || current.includes(end)) throw new Error('CLAUDE.md has a damaged foldlens block; remove it first (nothing was changed)');
  return `${current.trim() === '' ? '' : `${current}${current.endsWith('\n') ? '' : eol}${eol}`}${snippet}${eol}`;
}
export const mergeClaudeMd = (current: string): string => mergeBlock(current, BLOCK_START, BLOCK_END, CLAUDE_MD_SNIPPET);
export const mergeHighMode = (current: string): string => mergeBlock(current, HIGH_START, HIGH_END, HIGH_MODE_SNIPPET);

export interface InitPlan {
  actions: string[];
  warnings: string[];
  /** Paths to commit. */
  files: string[];
}

export function initCloud(root: string, bundle: Buffer, opts: { dryRun: boolean; claudeMd?: boolean; highMode?: boolean; probe?: boolean }): InitPlan {
  const { dryRun, claudeMd = false, highMode = false, probe = false } = opts;
  const memo = claudeMd || highMode;
  const settingsRel = '.claude/settings.json';
  for (const rel of [DROPIN_FILE, settingsRel, '.gitignore']) assertPlain(root, rel);
  // Claude Code reads either location; use the one the project already has.
  const memoryRel = !existsSync(join(root, 'CLAUDE.md')) && existsSync(join(root, '.claude/CLAUDE.md')) ? '.claude/CLAUDE.md' : 'CLAUDE.md';
  if (memo) assertPlain(root, memoryRel);
  if (probe) assertPlain(root, PROBE_FILE);

  // Everything is computed before anything is written, so a bad settings file changes nothing.
  const settingsPath = join(root, settingsRel);
  let before = '';
  let current: unknown = {};
  const readUtf8 = (rel: string): string => (existsSync(join(root, rel)) ? decodeUtf8(readFileSync(join(root, rel)), rel) : '');
  if (existsSync(settingsPath)) {
    const raw = readFileSync(settingsPath);
    before = raw.toString('utf8');
    try {
      const json = decodeText(raw);
      current = json.trim() === '' ? {} : JSON.parse(json);
    } catch {
      throw new Error(`${settingsRel} is not valid JSON; fix it first (nothing was changed)`);
    }
  }
  const after = withEolOf(before, `${JSON.stringify(mergeSettings(current), null, 2)}\n`);

  const bundlePath = join(root, DROPIN_FILE);
  // With core.autocrlf Git checks the same file out with other line endings.
  const sameBundle = existsSync(bundlePath) && toLf(readFileSync(bundlePath, 'latin1')) === toLf(bundle.toString('latin1'));
  const ignorePath = join(root, '.gitignore');
  const ignore = readUtf8('.gitignore');
  const hasIgnore = ignore.split(/\r?\n/).some((l) => /^\/?\.foldlens\/?$/.test(l.trim()));

  const memoryPath = join(root, memoryRel);
  const memory = memo ? readUtf8(memoryRel) : '';
  let newMemory = memory;
  if (claudeMd) newMemory = mergeClaudeMd(newMemory);
  if (highMode) newMemory = mergeHighMode(newMemory);
  const topics = [...(claudeMd ? ['when to use exec'] : []), ...(highMode ? ['fewer turns at effort high'] : [])].join('; ');

  const probePath = join(root, PROBE_FILE);
  const oldProbe = probe && existsSync(probePath) ? readFileSync(probePath, 'utf8') : '';
  const foreignProbe = oldProbe !== '' && !oldProbe.includes(PROBE_MARK);
  const writeProbe = probe && !foreignProbe && toLf(oldProbe) !== PROBE_AGENT;

  const actions = [
    `${sameBundle ? 'keep  ' : 'write '} ${DROPIN_FILE} (${(bundle.length / 1024).toFixed(0)}KB, no dependencies)`,
    `${after === before ? 'keep  ' : before ? 'merge ' : 'create'} ${settingsRel}`,
    `${hasIgnore ? 'keep  ' : 'append'} .gitignore (.foldlens/)`,
    ...(memo ? [`${newMemory === memory ? 'keep  ' : memory ? 'merge ' : 'create'} ${memoryRel} (${topics})`] : []),
    ...(probe ? [`${writeProbe ? 'write ' : 'keep  '} ${PROBE_FILE} (clean-room subagent)`] : []),
  ];
  if (!dryRun) {
    if (!sameBundle) {
      writeAtomic(bundlePath, bundle);
      chmodSync(bundlePath, 0o755);
    }
    if (after !== before) writeAtomic(settingsPath, after);
    if (!hasIgnore) writeAtomic(ignorePath, `${ignore}${withEolOf(ignore, `${ignore && !ignore.endsWith('\n') ? '\n' : ''}.foldlens/\n`)}`);
    if (newMemory !== memory) writeAtomic(memoryPath, newMemory);
    if (writeProbe) writeAtomic(probePath, PROBE_AGENT);
  }
  const warnings = [DROPIN_FILE, settingsRel, ...(memo ? [memoryRel] : []), ...(probe ? [PROBE_FILE] : [])].filter((rel) => isIgnored(root, rel)).map((rel) => `${rel} is ignored by git, so cloud sessions will not get it: commit it with "git add -f"`);
  if (foreignProbe) warnings.push(`${PROBE_FILE} exists and was not written by FoldLens, so it was left alone`);
  return { actions, warnings, files: ['.claude', '.gitignore', ...(memo && memoryRel === 'CLAUDE.md' ? [memoryRel] : [])] };
}
