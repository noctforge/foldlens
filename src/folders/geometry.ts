import { brief, parseJson } from './json.ts';
import { clip, inlineList, sample, share } from './shared.ts';
import type { FoldBody, Folder, FoldInput } from './types.ts';

const OBJ_LINE = /^(?:v|vn|vt|vp|f|l|p|o|g|s|usemtl|mtllib)\s|^#/;
const EXT = /\.(obj|stl|ply|svg|gltf)\b/i;

type Kind = 'obj' | 'stl' | 'ply' | 'svg' | 'gltf';

class Bounds {
  min = [Infinity, Infinity, Infinity];
  max = [-Infinity, -Infinity, -Infinity];
  bad = 0;
  add(values: number[]): void {
    for (let i = 0; i < 3; i++) {
      const v = values[i]!;
      if (!Number.isFinite(v)) {
        this.bad++;
        return;
      }
    }
    for (let i = 0; i < 3; i++) {
      this.min[i] = Math.min(this.min[i]!, values[i]!);
      this.max[i] = Math.max(this.max[i]!, values[i]!);
    }
  }
  toString(): string {
    if (this.min[0] === Infinity) return 'bounds: n/a';
    const f = (a: number[]): string => a.map((n) => Number(n.toPrecision(6))).join(' ');
    return `bounds: min(${f(this.min)}) max(${f(this.max)}) size(${f(this.max.map((m, i) => m - this.min[i]!))})`;
  }
}

function isGltf(v: unknown): v is Record<string, any> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, any>;
  return typeof o['asset']?.version === 'string' && ['meshes', 'nodes', 'accessors', 'scenes', 'buffers'].some((k) => Array.isArray(o[k]));
}

function kindOf({ text, lines, command, filePath }: FoldInput): Kind | null {
  const head = text.slice(0, 2000).trimStart();
  if (/^ply\s/.test(head)) return 'ply';
  if (/^solid\b/.test(head) && /\bfacet normal\b/.test(text.slice(0, 5000))) return 'stl';
  if (/^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]{0,1500}?-->\s*)?(?:<!DOCTYPE svg[^>]*>\s*)?<svg\b/i.test(head)) return 'svg';
  if (head.startsWith('{') && /"asset"\s*:/.test(text) && /"(?:meshes|accessors|bufferViews|nodes|scenes)"\s*:/.test(text)) return isGltf(parseJson(text)) ? 'gltf' : null;
  const s = sample(lines);
  const named = EXT.exec(filePath ?? command ?? '')?.[1]?.toLowerCase() === 'obj';
  return share(s, OBJ_LINE) > (named ? 0.7 : 0.9) && share(s, /^(?:v|vn|vt|f)\s/) > 0.5 ? 'obj' : null;
}

function headTail(lines: string[], head: number, tail: number): string[] {
  return ['head:', ...lines.slice(0, head).map((l) => `  ${clip(l, 160)}`), 'tail:', ...lines.filter((l) => l.trim() !== '').slice(-tail).map((l) => `  ${clip(l, 160)}`)];
}

function foldObj(lines: string[]): FoldBody {
  const count = { v: 0, vt: 0, vn: 0, f: 0, l: 0 };
  const names = { o: [] as string[], g: [] as string[], usemtl: [] as string[], mtllib: [] as string[] };
  const sides = new Map<number, number>();
  const bounds = new Bounds();
  const issues: string[] = [];
  const faces: { n: number; idx: number[] }[] = [];
  let unknown = 0;
  lines.forEach((line, i) => {
    const p = line.trim().split(/\s+/);
    const tag = p[0]!;
    if (tag === '' || tag.startsWith('#')) return;
    if (tag === 'v') {
      count.v++;
      const before = bounds.bad;
      bounds.add([Number(p[1]), Number(p[2]), Number(p[3])]);
      if (bounds.bad > before) issues.push(`L${i + 1}: non-finite vertex: ${clip(line, 80)}`);
    } else if (tag === 'f') {
      count.f++;
      sides.set(p.length - 1, (sides.get(p.length - 1) ?? 0) + 1);
      faces.push({ n: i + 1, idx: p.slice(1).map((x) => parseInt(x, 10)) });
      if (p.length < 4) issues.push(`L${i + 1}: face with ${p.length - 1} vertices`);
    } else if (tag === 'vt' || tag === 'vn' || tag === 'l') count[tag]++;
    else if (tag in names) names[tag as keyof typeof names].push(p.slice(1).join(' '));
    else if (tag !== 's' && tag !== 'vp' && tag !== 'p') {
      unknown++;
      if (unknown <= 3) issues.push(`L${i + 1}: unknown directive: ${clip(line, 80)}`);
    }
  });
  for (const f of faces) {
    const bad = f.idx.find((x) => !Number.isInteger(x) || x === 0 || Math.abs(x) > count.v);
    // A partial view (head -n) legitimately has faces without their vertices.
    if (bad !== undefined && count.v > 0) issues.push(`L${f.n}: face index ${bad} out of range (1..${count.v})`);
    else if (new Set(f.idx).size < f.idx.length) issues.push(`L${f.n}: degenerate face ${f.idx.join(' ')}`);
  }
  const distinct = (a: string[]): string[] => [...new Set(a)];
  const out = [
    `Wavefront OBJ: ${count.v} vertices, ${count.vt} uvs, ${count.vn} normals, ${count.f} faces${sides.size ? ` (${[...sides].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => `${k}-gon ×${n}`).join(', ')})` : ''}`,
    bounds.toString(),
  ];
  for (const [label, list] of [['objects', names.o], ['groups', names.g], ['materials', names.usemtl], ['mtllib', names.mtllib]] as const) {
    if (list.length) out.push(`${label} (${distinct(list).length}): ${inlineList(distinct(list), 20)}`);
  }
  out.push(...renderIssues(issues), ...headTail(lines, 8, 3));
  return { body: out.join('\n'), signals: issues.length };
}

const renderIssues = (issues: string[]): string[] =>
  issues.length === 0 ? ['anomalies: none found'] : [`anomalies (${issues.length}):`, ...issues.slice(0, 12).map((x) => `  ${x}`), ...(issues.length > 12 ? [`  +${issues.length - 12} more`] : [])];

function foldStl(lines: string[]): FoldBody {
  const bounds = new Bounds();
  let facets = 0;
  let zero = 0;
  let verts = 0;
  const issues: string[] = [];
  lines.forEach((line, i) => {
    const p = line.trim().split(/\s+/);
    if (p[0] === 'facet') {
      facets++;
      if (p.slice(2).every((x) => Number(x) === 0)) zero++;
    } else if (p[0] === 'vertex') {
      verts++;
      const before = bounds.bad;
      bounds.add(p.slice(1).map(Number));
      if (bounds.bad > before) issues.push(`L${i + 1}: non-finite vertex: ${clip(line.trim(), 80)}`);
    }
  });
  if (zero) issues.push(`${zero} facets with zero normals`);
  if (verts !== facets * 3) issues.push(`${verts} vertices for ${facets} facets (expected ${facets * 3})`);
  if (!lines.some((l) => l.startsWith('endsolid'))) issues.push('missing endsolid: file or view is truncated');
  return { body: [`ASCII STL: ${clip(lines[0]!.trim(), 100)}, ${facets} facets`, bounds.toString(), ...renderIssues(issues), ...headTail(lines, 8, 3)].join('\n'), signals: issues.length };
}

function foldPly(lines: string[]): FoldBody {
  const end = lines.findIndex((l) => l.trim() === 'end_header');
  const header = lines.slice(0, end < 0 ? 40 : end + 1);
  const declared = header.filter((l) => l.startsWith('element ')).map((l) => l.split(/\s+/));
  const vertices = Number(declared.find((d) => d[1] === 'vertex')?.[2] ?? 0);
  const expected = declared.reduce((a, d) => a + Number(d[2] ?? 0), 0);
  const data = end < 0 ? [] : lines.slice(end + 1).filter((l) => l.trim() !== '');
  const bounds = new Bounds();
  for (const l of data.slice(0, vertices)) bounds.add(l.trim().split(/\s+/).slice(0, 3).map(Number));
  const issues: string[] = [];
  if (bounds.bad) issues.push(`${bounds.bad} non-finite vertices`);
  if (end >= 0 && data.length !== expected) issues.push(`${data.length} data rows, header declares ${expected}`);
  return { body: ['PLY header:', ...header.map((l) => `  ${clip(l, 160)}`), bounds.toString(), ...renderIssues(issues), ...headTail(data, 5, 3)].join('\n'), signals: issues.length };
}

function foldSvg(text: string): FoldBody {
  const root = /<svg\b[^>]*>/i.exec(text)?.[0] ?? '';
  const tags = new Map<string, number>();
  for (const m of text.matchAll(/<([a-zA-Z][\w:-]{0,40})/g)) tags.set(m[1]!, (tags.get(m[1]!) ?? 0) + 1);
  const ids = [...text.matchAll(/\sid="([^"]{1,80})"/g)].map((m) => m[1]!);
  const colors = [...new Set([...text.matchAll(/(?:fill|stroke|stop-color)[=:]\s?"?(#[0-9a-f]{3,8}|[a-z]+\([^)]{1,60}\))/gi)].map((m) => m[1]!))];
  const pathBytes = [...text.matchAll(/\sd="([^"]*)"/g)].reduce((a, m) => a + m[1]!.length, 0);
  const issues: string[] = [];
  if (!/<\/svg>\s*$/i.test(text)) issues.push('missing </svg>: file or view is truncated');
  const nan = (text.match(/\bNaN\b/g) ?? []).length;
  if (nan) issues.push(`${nan} NaN values`);
  const dupes = ids.length - new Set(ids).size;
  if (dupes) issues.push(`${dupes} duplicate ids`);
  if (/<script\b/i.test(text)) issues.push('contains <script>');
  const outline = text
    .replace(/\s(d|points|transform|href|xlink:href)="([^"]{60})[^"]*"/g, ' $1="$2…"')
    .split(/\n|(?<=>)(?=<)/)
    .filter((l) => l.trim() !== '')
    .slice(0, 14)
    .map((l) => `  ${clip(l.trim(), 200)}`);
  return {
    body: [
      `SVG ${clip(root, 400)}`,
      `elements: ${[...tags].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([k, n]) => `${k}×${n}`).join(', ')}; path data ${pathBytes} chars`,
      ids.length ? `ids (${ids.length}): ${inlineList(ids, 30)}` : 'ids: none',
      colors.length ? `colors (${colors.length}): ${inlineList(colors, 16)}` : '',
      ...renderIssues(issues),
      'outline:',
      ...outline,
    ].filter(Boolean).join('\n'),
    signals: issues.length,
  };
}

function foldGltf(g: Record<string, any>): FoldBody {
  const list = (k: string): any[] => (Array.isArray(g[k]) ? (g[k] as any[]) : []);
  const accessors = list('accessors');
  const bounds = new Bounds();
  const issues: string[] = [];
  let vertices = 0;
  let triangles = 0;
  const positions = new Set<number>();
  for (const [mi, mesh] of list('meshes').entries()) {
    for (const prim of mesh?.primitives ?? []) {
      const pos = prim?.attributes?.POSITION;
      const a = accessors[pos];
      if (!a) issues.push(`mesh ${mi}: POSITION accessor ${pos} missing`);
      else {
        if (!positions.has(pos)) vertices += a.count ?? 0;
        positions.add(pos);
        if (a.min && a.max) {
          bounds.add(a.min);
          bounds.add(a.max);
        } else issues.push(`accessor ${pos}: POSITION without min/max`);
      }
      const idx = prim?.indices === undefined ? a : accessors[prim.indices];
      if (prim?.indices !== undefined && !idx) issues.push(`mesh ${mi}: indices accessor ${prim.indices} missing`);
      if ((prim?.mode ?? 4) === 4) triangles += Math.floor((idx?.count ?? 0) / 3);
      if (prim?.material !== undefined && !list('materials')[prim.material]) issues.push(`mesh ${mi}: material ${prim.material} missing`);
    }
  }
  accessors.forEach((a, i) => {
    if (a?.bufferView !== undefined && !list('bufferViews')[a.bufferView]) issues.push(`accessor ${i}: bufferView ${a.bufferView} missing`);
  });
  const nodes = list('nodes');
  nodes.forEach((n, i) => {
    if (n?.mesh !== undefined && !list('meshes')[n.mesh]) issues.push(`node ${i}: mesh ${n.mesh} missing`);
    for (const c of n?.children ?? []) if (!nodes[c]) issues.push(`node ${i}: child ${c} missing`);
  });
  const names = (k: string): string[] => list(k).map((x, i) => String(x?.name ?? `#${i}`));
  const uri = (u: unknown): string => (typeof u !== 'string' ? 'embedded/glb' : u.startsWith('data:') ? `data URI ${u.length} chars` : clip(u, 80));
  const out = [
    `glTF ${g['asset'].version}${g['asset'].generator ? ` by ${clip(String(g['asset'].generator), 60)}` : ''}: ${vertices} vertices, ${triangles} triangles`,
    bounds.toString(),
    `counts: ${Object.keys(g).filter((k) => Array.isArray(g[k])).map((k) => `${k} ${g[k].length}`).join(', ')}`,
  ];
  for (const k of ['nodes', 'meshes', 'materials', 'animations', 'textures', 'cameras', 'skins']) if (list(k).length) out.push(`${k}: ${inlineList(names(k), 20)}`);
  if (g['extensionsUsed']) out.push(`extensions: ${inlineList(g['extensionsUsed'] as string[], 20)}`);
  for (const b of list('buffers').slice(0, 5)) out.push(`buffer: ${b?.byteLength ?? '?'} bytes, ${uri(b?.uri)}`);
  for (const im of list('images').slice(0, 10)) out.push(`image: ${uri(im?.uri)}`);
  out.push(...renderIssues(issues));
  for (const k of ['nodes', 'meshes', 'materials']) if (list(k)[0]) out.push(`${k}[0]: ${clip(brief(list(k)[0]), 300)}`);
  return { body: out.join('\n'), signals: issues.length };
}

export const geometry: Folder = {
  name: 'geometry-asset',
  detect: (input: FoldInput): boolean => kindOf(input) !== null,
  fold(input: FoldInput): FoldBody | null {
    switch (kindOf(input)) {
      case 'obj':
        return foldObj(input.lines);
      case 'stl':
        return foldStl(input.lines);
      case 'ply':
        return foldPly(input.lines);
      case 'svg':
        return foldSvg(input.text);
      case 'gltf':
        return foldGltf(parseJson(input.text) as Record<string, any>);
      default:
        return null;
    }
  },
};
