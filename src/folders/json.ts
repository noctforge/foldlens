import { isErrorLine } from '../core/text.ts';
import { inlineList } from './shared.ts';
import type { FoldBody, Folder, FoldInput } from './types.ts';

interface Field {
  types: Set<string>;
  count: number;
  min?: number;
  max?: number;
  values?: Map<string, number>;
}

const typeOf = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'int' : 'float') : typeof v);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseJson(text: string): unknown {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    // JSON Lines: treat as an array of records.
    const lines = t.split('\n').filter((l) => l.trim() !== '');
    if (lines.length < 5) return undefined;
    try {
      return lines.map((l) => JSON.parse(l) as unknown);
    } catch {
      return undefined;
    }
  }
}

/** Compact JSON with long strings, long arrays and deep nesting shortened. */
export function brief(v: unknown, depth = 0): string {
  if (typeof v === 'string') return JSON.stringify(v.length > 80 ? `${v.slice(0, 80)}…(${v.length} chars)` : v);
  if (Array.isArray(v)) {
    if (depth >= 4) return `[…${v.length}]`;
    const items = v.slice(0, 4).map((x) => brief(x, depth + 1));
    return `[${items.join(',')}${v.length > 4 ? `,…+${v.length - 4}` : ''}]`;
  }
  if (isObject(v)) {
    const entries = Object.entries(v);
    if (depth >= 4) return `{…${entries.length} keys}`;
    const shown = entries.slice(0, 30).map(([k, x]) => `${JSON.stringify(k)}:${brief(x, depth + 1)}`);
    return `{${shown.join(',')}${entries.length > 30 ? `,…+${entries.length - 30} keys` : ''}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

const MAX_FIELDS = 120;
function collect(v: unknown, path: string, schema: Map<string, Field>, depth: number): void {
  let f = schema.get(path);
  if (!f) {
    if (schema.size >= MAX_FIELDS) return;
    schema.set(path, (f = { types: new Set(), count: 0 }));
  }
  f.count++;
  f.types.add(typeOf(v));
  if (typeof v === 'number') {
    f.min = Math.min(f.min ?? v, v);
    f.max = Math.max(f.max ?? v, v);
  } else if (typeof v === 'string' || typeof v === 'boolean') {
    f.values ??= new Map();
    if (f.values.size <= 12) f.values.set(String(v), (f.values.get(String(v)) ?? 0) + 1);
  }
  if (depth > 6) return;
  if (Array.isArray(v)) {
    // Numeric buffers would dominate runtime; a sample is enough to infer the element type.
    const items = v.length > 2000 && typeof v[0] === 'number' ? v.slice(0, 200) : v;
    for (const x of items) collect(x, `${path}[]`, schema, depth + 1);
  } else if (isObject(v)) for (const [k, x] of Object.entries(v)) collect(x, path ? `${path}.${k}` : k, schema, depth + 1);
}

function renderSchema(schema: Map<string, Field>, base: number): string[] {
  return [...schema]
    .filter(([p]) => p !== '')
    .map(([p, f]) => {
      const optional = !p.includes('[]') && !p.includes('.') && f.count < base ? `? (${f.count}/${base})` : '';
      let detail = '';
      if (f.min !== undefined && f.min !== f.max) detail = ` ${f.min}..${f.max}`;
      else if (f.values && f.values.size > 1 && f.values.size <= 8 && f.count > f.values.size * 3) {
        detail = ` {${[...f.values].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k.slice(0, 24)}×${n}`).join(', ')}}`;
      }
      return `  ${p}${optional}: ${[...f.types].sort().join('|')}${detail}`;
    });
}

interface Found {
  path: string;
  items: unknown[];
  size: number;
}
/** Every sizeable array, biggest first, so an envelope such as {data:[…800…]} is unwrapped. */
function bigArrays(v: unknown, path: string, depth: number, out: Found[]): void {
  if (depth > 4) return;
  if (Array.isArray(v)) {
    if (v.length >= 8) out.push({ path: path || '(root)', items: v, size: v.length * (isObject(v[0]) ? 10 : 1) });
    else v.forEach((x, i) => bigArrays(x, `${path}[${i}]`, depth + 1, out));
  } else if (isObject(v)) for (const [k, x] of Object.entries(v)) bigArrays(x, path ? `${path}.${k}` : k, depth + 1, out);
}

/** Records whose shape differs from the norm, that mention an error, or hold a rare enum value. */
function anomalies(items: unknown[], schema: Map<string, Field>): { i: number; why: string }[] {
  const shape = (v: unknown): string => (isObject(v) ? Object.entries(v).map(([k, x]) => `${k}:${typeOf(x) === 'float' ? 'int' : typeOf(x)}`).sort().join() : typeOf(v));
  const shapes = new Map<string, number>();
  const keys = items.map(shape);
  for (const k of keys) shapes.set(k, (shapes.get(k) ?? 0) + 1);
  const rareLimit = Math.max(1, Math.floor(items.length * 0.02));
  const rareValues = new Map<string, Set<string>>();
  for (const [p, f] of schema) {
    if (p.includes('.') || p.includes('[]') || !f.values || f.values.size > 8 || f.values.size < 2) continue;
    const rare = [...f.values].filter(([, n]) => n <= rareLimit).map(([v]) => v);
    if (rare.length) rareValues.set(p, new Set(rare));
  }
  const out: { i: number; why: string }[] = [];
  items.forEach((item, i) => {
    if (shapes.get(keys[i]!)! <= rareLimit && shapes.size > 1) return void out.push({ i, why: 'unusual shape' });
    if (!isObject(item)) return;
    for (const [k, v] of Object.entries(item)) {
      if (rareValues.get(k)?.has(String(v))) return void out.push({ i, why: `rare ${k}` });
      if (/^(?:error|errors|exception)$/i.test(k) && v && !(Array.isArray(v) && v.length === 0)) return void out.push({ i, why: `has ${k}` });
      if (typeof v === 'string' && v.length < 400 && !(schema.get(k)?.values?.size === 1) && isErrorLine(v) && shapes.size <= 8) return void out.push({ i, why: `error text in ${k}` });
    }
  });
  return out;
}

export function foldJsonValue(value: unknown): FoldBody {
  const found: Found[] = [];
  bigArrays(value, '', 0, found);
  found.sort((a, b) => b.size - a.size);
  const main = found.find((f) => isObject(f.items[0])) ?? found[0];
  const out: string[] = [];
  let signals = 0;

  if (!Array.isArray(value) && isObject(value)) {
    const rest = main ? Object.entries(value).map(([k, v]) => [k, Array.isArray(v) && v.length >= 8 ? `<array ${v.length}>` : v]) : Object.entries(value);
    out.push(`root object, ${Object.keys(value).length} keys: ${inlineList(Object.keys(value), 40)}`);
    out.push(brief(Object.fromEntries(rest)).slice(0, 1200));
  }
  for (const f of main ? [main, ...found.filter((x) => x !== main).slice(0, 5)] : []) {
    if (typeof f.items[0] === 'number') {
      let min = Infinity;
      let max = -Infinity;
      let bad = 0;
      for (const x of f.items) {
        if (typeof x !== 'number') bad++;
        else {
          if (x < min) min = x;
          if (x > max) max = x;
        }
      }
      out.push(`${f.path}: number[${f.items.length}] range ${min}..${max}, head ${brief(f.items.slice(0, 4))}${bad ? `, ${bad} NON-NUMERIC` : ''}`);
      signals += bad;
      continue;
    }
    if (f !== main) {
      out.push(`${f.path}: ${typeOf(f.items[0])}[${f.items.length}], first ${brief(f.items[0]).slice(0, 200)}`);
      continue;
    }
    const schema = new Map<string, Field>();
    for (const item of f.items) collect(item, '', schema, 0);
    out.push(`${f.path}: array of ${f.items.length}; schema (${schema.size - 1} fields${schema.size >= MAX_FIELDS ? ', capped' : ''}):`);
    out.push(...renderSchema(schema, f.items.length));
    const odd = anomalies(f.items, schema);
    signals += odd.length;
    if (odd.length) {
      out.push(`anomalies (${odd.length}):`, ...odd.slice(0, 8).map((a) => `  [${a.i}] ${a.why}: ${brief(f.items[a.i]).slice(0, 400)}`));
      if (odd.length > 8) out.push(`  +${odd.length - 8} more at ${odd.slice(8, 48).map((a) => a.i).join(',')}`);
    }
    out.push('head:', ...f.items.slice(0, 3).map((x, i) => `  [${i}] ${brief(x).slice(0, 500)}`));
    out.push('tail:', `  [${f.items.length - 1}] ${brief(f.items.at(-1)).slice(0, 500)}`);
  }
  if (!main) {
    const schema = new Map<string, Field>();
    collect(value, '', schema, 0);
    out.push(`schema (${schema.size - 1} fields${schema.size >= MAX_FIELDS ? ', capped' : ''}):`, ...renderSchema(schema, 1));
  }
  return { body: out.join('\n'), signals };
}

export const json: Folder = {
  name: 'json',
  detect: ({ text }: FoldInput): boolean => parseJson(text) !== undefined,
  fold: ({ text }: FoldInput): FoldBody | null => foldJsonValue(parseJson(text)),
};
