import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../core/config.ts';
import { nativeShownBytes, nativeView, type Route } from '../core/native.ts';
import { byteLen, estimateTokens, fmtBytes, fmtTokens } from '../core/text.ts';
import { planFold } from '../folders/index.ts';
import { handleHook } from '../hooks/handlers.ts';
import { Store } from '../store/store.ts';
import { burnUnits } from '../xray/analyze.ts';
import { apiJson, blenderLog, failingOutput, gltfScene, objMesh, smallOutput, testRun } from './fixtures.ts';

/** Assumptions are few, visible and printed with the results. */
export const ASSUMPTIONS = {
  /** Later turns that carry the output. */
  turnsHeld: 60,
  /** Context already cached when an extra turn happens. */
  contextTokens: 60_000,
  /** Output tokens of one extra turn. */
  turnOutputTokens: 300,
  /** Size of a targeted follow-up read. */
  followUpBytes: 2048,
  /** Share of folds after which Claude pulls part of the full text back. */
  expandRate: 0.2,
};

interface Scenario {
  name: string;
  route: Route;
  via: string;
  command?: string;
  filePath?: string;
  text: string;
  /** Strings that must be visible for the agent to act without another call. */
  needles: string[];
  /** The same fact as it appears in the raw text, when the fold states it differently. */
  rawNeedles?: string[];
}

const SCENARIOS: Scenario[] = [
  { name: '600 tests, 1 failure', route: 'bash-failed', via: 'fl_exec', command: 'npm test', text: testRun(), needles: ['expected 0.82 to be close to 0.5', '.test.ts:88:31'] },
  { name: 'Blender render, 3,400 lines, 2 errors', route: 'bash', via: 'hook', command: 'blender -b hero.blend -a', text: blenderLog(), needles: ['iorLevel', 'hull_normal_4k.exr'] },
  { name: 'OBJ mesh, `cat`', route: 'bash', via: 'hook', command: 'cat hero.obj', text: objMesh(), needles: ['v nan 0.500 0.250'] },
  { name: 'glTF scene, Read', route: 'read', via: 'hook', filePath: 'hero.gltf', text: gltfScene(), needles: ['material 7 missing'], rawNeedles: ['"material": 7'] },
  { name: '800-item JSON, MCP tool', route: 'mcp', via: 'hook', text: apiJson(), needles: ['crashed', '"job":null'] },
  { name: 'Control: 2KB output', route: 'bash', via: 'hook', command: 'ls', text: smallOutput(), needles: [] },
];

export interface Row {
  name: string;
  via: string;
  folder: string;
  raw: number;
  native: number;
  folded: number;
  nativeSees: boolean;
  foldedSees: boolean;
  /** Input-token equivalents over the session. */
  sizeNative: number;
  sizeFolded: number;
  retryNative: number;
  retryFolded: number;
  ms: number;
}

export function extraTurnUnits(cfg: Config, resultBytes: number): number {
  const a = ASSUMPTIONS;
  return (a.contextTokens * cfg.rateCacheRead + a.turnOutputTokens * cfg.rateOutput) / cfg.rateInput + burnUnits(estimateTokens(resultBytes), a.turnsHeld, cfg);
}

export function runScenarios(cfg: Config): Row[] {
  return SCENARIOS.map((s) => {
    const raw = byteLen(s.text);
    const native = nativeShownBytes(raw, s.route);
    const req = {
      text: s.text,
      signature: s.name,
      command: s.command,
      filePath: s.filePath,
      nativeBytes: native,
      persisted: s.route !== 'bash-failed' && native < raw,
      recall: (id: string) => `fl_read id=${id} lines=1-120 (or fl_search)`,
    };
    const times: number[] = [];
    let plan = null as ReturnType<typeof planFold>;
    for (let i = 0; i < 9; i++) {
      const t = performance.now();
      plan = planFold(req, cfg);
      times.push(performance.now() - t);
    }
    const nativeText = nativeView(s.text, s.route);
    const foldedText = plan?.text ?? nativeText;
    const folded = plan?.bytes ?? native;
    const nativeSees = (s.rawNeedles ?? s.needles).every((x) => nativeText.includes(x));
    const foldedSees = s.needles.every((x) => foldedText.includes(x));
    const size = (bytes: number): number => burnUnits(estimateTokens(bytes), ASSUMPTIONS.turnsHeld, cfg);
    const extra = extraTurnUnits(cfg, ASSUMPTIONS.followUpBytes);
    return {
      name: s.name,
      via: s.via,
      folder: plan?.folder ?? 'pass-through',
      raw,
      native,
      folded,
      nativeSees,
      foldedSees,
      sizeNative: size(native),
      sizeFolded: size(folded),
      retryNative: nativeSees ? 0 : extra,
      retryFolded: (foldedSees ? 0 : extra) + (plan ? extra * ASSUMPTIONS.expandRate : 0),
      ms: times.toSorted((a, b) => a - b)[4]!,
    };
  });
}

export interface LoopResult {
  calls: number;
  alerts: number;
  firedAt: number;
  alertBytes: number;
}

/** Drives the real hook handler, journal included, in a throw-away project. */
export function runLoop(calls = 10): LoopResult {
  const dir = mkdtempSync(join(tmpdir(), 'foldlens-bench-'));
  const saved = { home: process.env['FOLDLENS_HOME'], project: process.env['CLAUDE_PROJECT_DIR'] };
  process.env['FOLDLENS_HOME'] = join(dir, 'home');
  process.env['CLAUDE_PROJECT_DIR'] = dir;
  try {
    let firedAt = 0;
    for (let i = 0; i < calls; i++) {
      const out = handleHook(JSON.stringify({ hook_event_name: 'PostToolUseFailure', session_id: 'bench', cwd: dir, tool_name: 'Bash', tool_input: { command: 'node scripts/render.mjs --frame 23' }, error: `Exit code 1\n${failingOutput(i)}` }));
      if (out && !firedAt) firedAt = i + 1;
    }
    const alerts = Store.forProject(dir).events('bench').filter((e) => e.e === 'alert');
    return { calls, alerts: alerts.length, firedAt, alertBytes: alerts.reduce((a, e) => a + e.bytes, 0) };
  } finally {
    for (const [k, v] of [['FOLDLENS_HOME', saved.home], ['CLAUDE_PROJECT_DIR', saved.project]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

const change = (from: number, to: number): string => {
  if (from === to) return '0%';
  const p = Math.round((1 - to / from) * 100);
  return p >= 0 ? `-${p}%` : `+${-p}%`;
};

export function renderBench(rows: Row[], loop: LoopResult, cfg: Config): string {
  const a = ASSUMPTIONS;
  const usd = (units: number): string => `$${((units * cfg.rateInput) / 1e6).toFixed(3)}`;
  const see = (b: boolean): string => (b ? 'yes' : '**no**');
  const total = (f: (r: Row) => number): number => rows.reduce((x, r) => x + f(r), 0);
  const nativeAll = total((r) => r.sizeNative + r.retryNative);
  const foldedAll = total((r) => r.sizeFolded + r.retryFolded);
  const avoided = loop.calls - loop.firedAt;
  const perCall = extraTurnUnits(cfg, byteLen(failingOutput(0)));
  const advisory = burnUnits(estimateTokens(loop.alertBytes), a.turnsHeld, cfg);
  return [
    '### What reaches the context',
    '',
    '"Claude Code alone" already truncates: 30KB inline limit, then a 2KB preview; failed commands are cut to 10KB. Savings are counted against that, not against the raw size.',
    '',
    '| Scenario | Raw | Claude Code alone | With FoldLens | Change | Problem visible: alone / FoldLens |',
    '|---|---:|---:|---:|---:|---|',
    ...rows.map((r) => `| ${r.name} (${r.via}) | ${fmtBytes(r.raw)} | ${fmtBytes(r.native)} | ${fmtBytes(r.folded)} | ${change(r.native, r.folded)} | ${r.folder === 'pass-through' ? 'n/a (untouched)' : `${see(r.nativeSees)} / ${see(r.foldedSees)}`} |`),
    '',
    `### Burn over the session (${a.turnsHeld} later turns)`,
    '',
    'Input-token equivalents: one cache write, then a cache read on every later turn. The retry columns are a model, not a measurement.',
    '',
    '| Scenario | Size only: alone | FoldLens | Retries: alone | FoldLens | Total change |',
    '|---|---:|---:|---:|---:|---:|',
    ...rows.map((r) => `| ${r.name} | ${fmtTokens(r.sizeNative)} | ${fmtTokens(r.sizeFolded)} | ${fmtTokens(r.retryNative)} | ${fmtTokens(r.retryFolded)} | ${change(r.sizeNative + r.retryNative, r.sizeFolded + r.retryFolded)} |`),
    `| **Total** | ${fmtTokens(total((r) => r.sizeNative))} | ${fmtTokens(total((r) => r.sizeFolded))} | ${fmtTokens(total((r) => r.retryNative))} | ${fmtTokens(total((r) => r.retryFolded))} | **${change(nativeAll, foldedAll)}** |`,
    '',
    `Reference cost: ${usd(nativeAll)} alone, ${usd(foldedAll)} with FoldLens (at $${cfg.rateInput} input, $${cfg.rateOutput} output, $${cfg.rateCacheRead} cache read, $${cfg.rateCacheWrite} cache write per MTok).`,
    '',
    '### Overnight loop',
    '',
    '| Identical failing calls | Advisories | Fired at call | Advisory size | Avoidable if heeded |',
    '|---:|---:|---:|---:|---:|',
    `| ${loop.calls} | ${loop.alerts} | ${loop.firedAt} | ${loop.alertBytes}B (${fmtTokens(advisory)} eq.) | up to ${avoided} turns, ${fmtTokens(avoided * perCall)} eq. |`,
    '',
    `Assumptions: ${a.turnsHeld} later turns; an extra turn re-reads ${fmtTokens(a.contextTokens)} cached tokens, writes ${a.turnOutputTokens} and returns ${fmtBytes(a.followUpBytes)}; it is needed whenever the problem is not visible, and after ${a.expandRate * 100}% of folds; 4 bytes per token.`,
    `Fold time: median ${Math.max(...rows.map((r) => r.ms)).toFixed(1)}ms on the slowest scenario (this machine).`,
    '',
  ].join('\n');
}
