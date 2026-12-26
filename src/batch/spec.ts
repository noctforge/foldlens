/** The batch input format. Strict on purpose: a misspelt field must not be silently ignored. */
export type Step =
  | { type: 'exec'; argv: string[]; cwd?: string; timeout_s?: number }
  | { type: 'read_slice'; path: string; lines?: string; match?: string; ignore_case?: boolean; context?: number }
  | { type: 'stat_summary'; paths: string[] }
  | { type: 'glob_count'; pattern: string; path?: string };

export interface BatchSpec {
  /** Unparsed: a bad step fails alone. */
  steps: unknown[];
  timeout_s?: number;
  max_bytes?: number;
}

export const MAX_STEPS = 40;
export const MAX_SPEC_BYTES = 256 * 1024;
/** Above about 30,000 characters Claude Code would replace the whole result by a 2KB preview. */
export const MAX_OUTPUT_BYTES = 28_000;
export const DEFAULT_OUTPUT_BYTES = 12_000;

export const EXAMPLE = '{"steps":[{"type":"read_slice","path":"src/a.ts","lines":"1-80"},{"type":"read_slice","path":"src/b.ts","match":"export"},{"type":"stat_summary","paths":["dist/app.js"]},{"type":"glob_count","pattern":"src/**/*.ts"},{"type":"exec","argv":["npm","test"],"timeout_s":90}]}';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function onlyKeys(o: Obj, allowed: string[]): void {
  const extra = Object.keys(o).find((k) => !allowed.includes(k));
  if (extra !== undefined) throw new Error(`unknown field "${extra.slice(0, 40)}"; allowed: ${allowed.join(', ')}`);
}

function str(o: Obj, key: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v === '') throw new Error(`"${key}" must be a non-empty string`);
  if (v.includes('\0')) throw new Error(`"${key}" contains a NUL byte`);
  return v;
}

function strings(o: Obj, key: string, max: number): string[] {
  const v = o[key];
  if (!Array.isArray(v) || v.length === 0 || v.length > max || !v.every((x): x is string => typeof x === 'string' && !x.includes('\0'))) throw new Error(`"${key}" must be an array of 1-${max} strings`);
  return v;
}

function range(o: Obj, key: string, min: number, max: number): number {
  const v = o[key];
  if (typeof v !== 'number' || !(v >= min && v <= max)) throw new Error(`"${key}" must be a number in ${min}..${max}`);
  return v;
}

export function parseSpec(text: string): BatchSpec {
  if (text.length > MAX_SPEC_BYTES) throw new Error(`the batch spec is larger than ${MAX_SPEC_BYTES / 1024}KB`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`the batch spec is not valid JSON (${e instanceof Error ? e.message.slice(0, 120) : 'parse error'}). Example:\n${EXAMPLE}`);
  }
  const o = Array.isArray(raw) ? { steps: raw } : raw;
  if (!isObj(o) || !Array.isArray(o['steps']) || o['steps'].length === 0) throw new Error(`the batch spec needs a non-empty "steps" array. Example:\n${EXAMPLE}`);
  onlyKeys(o, ['steps', 'timeout_s', 'max_bytes']);
  if (o['steps'].length > MAX_STEPS) throw new Error(`a batch holds at most ${MAX_STEPS} steps, got ${o['steps'].length}`);
  return {
    steps: o['steps'],
    ...(o['timeout_s'] === undefined ? {} : { timeout_s: range(o, 'timeout_s', 1, 86_400) }),
    ...(o['max_bytes'] === undefined ? {} : { max_bytes: range(o, 'max_bytes', 1000, MAX_OUTPUT_BYTES) }),
  };
}

const SHELL = /(?:^|[\\/])(?:(?:ba|z|da|k|fi|a)?sh|cmd|powershell|pwsh)(?:\.exe)?$/i;

export function parseStep(raw: unknown): Step {
  if (!isObj(raw)) throw new Error('a step must be an object');
  switch (raw['type']) {
    case 'exec': {
      onlyKeys(raw, ['type', 'argv', 'cwd', 'timeout_s']);
      if (typeof raw['argv'] === 'string') throw new Error('"argv" must be an array such as ["npm","test"]: there is no shell to split a string');
      const argv = strings(raw, 'argv', 256);
      if (argv[0]!.trim() === '') throw new Error('"argv" must start with a program');
      // Not a sandbox, only a rail: a command line hidden in one string is what this format avoids.
      if (SHELL.test(argv[0]!) && argv.slice(1).some((a) => /^(?:-[a-z]*c[a-z]*|\/c|-command|-encodedcommand)$/i.test(a))) throw new Error('inline shell code is not accepted in a batch: use one step per program, or "exec -- bash -c ..." on its own');
      return { type: 'exec', argv, ...(raw['cwd'] === undefined ? {} : { cwd: str(raw, 'cwd') }), ...(raw['timeout_s'] === undefined ? {} : { timeout_s: range(raw, 'timeout_s', 1, 86_400) }) };
    }
    case 'read_slice': {
      onlyKeys(raw, ['type', 'path', 'lines', 'match', 'ignore_case', 'context']);
      if (raw['ignore_case'] !== undefined && typeof raw['ignore_case'] !== 'boolean') throw new Error('"ignore_case" must be true or false');
      return {
        type: 'read_slice',
        path: str(raw, 'path'),
        ...(raw['lines'] === undefined ? {} : { lines: str(raw, 'lines') }),
        ...(raw['match'] === undefined ? {} : { match: str(raw, 'match') }),
        ...(raw['ignore_case'] === true ? { ignore_case: true } : {}),
        ...(raw['context'] === undefined ? {} : { context: Math.floor(range(raw, 'context', 0, 20)) }),
      };
    }
    case 'stat_summary':
      onlyKeys(raw, ['type', 'paths']);
      return { type: 'stat_summary', paths: strings(raw, 'paths', 64) };
    case 'glob_count':
      onlyKeys(raw, ['type', 'pattern', 'path']);
      return { type: 'glob_count', pattern: str(raw, 'pattern'), ...(raw['path'] === undefined ? {} : { path: str(raw, 'path') }) };
    default:
      throw new Error('"type" must be one of exec, read_slice, stat_summary, glob_count');
  }
}
