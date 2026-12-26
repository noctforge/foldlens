/** Deterministic fixtures: same bytes on every machine, no network, no clock. */
import type { TranscriptLine } from '../core/transcript.ts';

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pad = (n: number, w: number): string => String(n).padStart(w, '0');

/** Vitest-style verbose run: a one-line failure in the middle, details repeated at the end. */
export function testRun(total = 600, failAt = 287): string {
  const areas = ['renderer', 'materials', 'camera', 'loader', 'physics', 'scene', 'export', 'ui'];
  const out = ['> hero-scene@1.4.0 test', '> vitest run --reporter=verbose', ''];
  const r = rng(1);
  let failed: string[] = [];
  for (let i = 1; i <= total; i++) {
    const area = areas[i % areas.length]!;
    const name = `src/${area}/${area}.test.ts > ${area} > handles case ${pad(i, 3)}`;
    if (i === failAt) {
      failed = [`⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯`, '', ` FAIL  ${name}`, 'AssertionError: expected 0.82 to be close to 0.5, received difference is 0.32', '- Expected: 0.5', '+ Received: 0.82', ` ❯ src/${area}/${area}.test.ts:88:31`, ''];
      out.push(` × ${name} 14ms`, '   → expected 0.82 to be close to 0.5, received difference is 0.32');
    } else out.push(` ✓ ${name} ${Math.floor(r() * 9)}ms`);
  }
  const bad = failed.length > 0;
  out.push('', ...failed, bad ? ' Test Files  1 failed | 7 passed (8)' : ' Test Files  8 passed (8)', bad ? `      Tests  1 failed | ${total - 1} passed (${total})` : `      Tests  ${total} passed (${total})`, '   Duration  9.41s (transform 1.2s, setup 0ms, collect 3.1s, tests 4.8s)', '');
  return out.join('\n');
}

/** Headless Blender render with two errors buried in the progress output. */
export function blenderLog(frames = 64): string {
  const r = rng(2);
  const out = ['Blender 4.5.3 LTS (hash 1b2c3d4e5f6a built 2026-09-09 01:28:40)', 'Read blend: "/workspace/scenes/hero.blend"', 'Info: Using device OPTIX (CUDA fallback enabled)'];
  let mem = 212;
  for (let f = 1; f <= frames; f++) {
    if (f === 23) out.push("ERROR (gpu.shader): 'principled_fresnel' FragShader: error C1503: undefined variable \"iorLevel\"", '      | 0(412) : error C1503: undefined variable "iorLevel"');
    if (f === 47) out.push("Error: Cannot read '/workspace/textures/hull_normal_4k.exr': No such file or directory");
    for (let s = 0; s < 50; s++) {
      mem += r() * 2 - 0.9;
      out.push(`Fra:${f} Mem:${mem.toFixed(2)}M (Peak ${(mem + 40).toFixed(2)}M) | Time:00:${pad(Math.floor(s / 4), 2)}.${pad(Math.floor(r() * 100), 2)} | Remaining:00:${pad(Math.floor((50 - s) / 3), 2)}.${pad(Math.floor(r() * 100), 2)} | Mem:${(mem / 2).toFixed(2)}M, Peak:${(mem / 2 + 9).toFixed(2)}M | Scene, ViewLayer | Sample ${s * 8}/400`);
    }
    out.push(`Saved: '/workspace/out/frame_${pad(f, 4)}.png'`, ` Time: 00:13.${pad(Math.floor(r() * 100), 2)} (Saving: 00:00.${pad(Math.floor(r() * 100), 2)})`, '');
  }
  out.push('Blender quit', '');
  return out.join('\n');
}

/** Small enough for Claude Code to print inline, which is where raw geometry hurts most. */
export function objMesh(rings = 22, segments = 28): string {
  const out = ['# Blender 4.5.3 LTS', 'mtllib hero.mtl', 'o Hull'];
  const r = rng(3);
  for (let i = 0; i < rings; i++) for (let j = 0; j < segments; j++) {
    const a = (j / segments) * Math.PI * 2;
    const radius = 1 + 0.3 * Math.sin((i / rings) * Math.PI) + r() * 0.01;
    out.push(`v ${(Math.cos(a) * radius).toFixed(3)} ${(i / rings).toFixed(3)} ${(Math.sin(a) * radius).toFixed(3)}`);
  }
  out.push('v nan 0.500 0.250', 'usemtl HullPaint', 's 1');
  for (let i = 0; i < rings - 1; i++) for (let j = 0; j < segments; j++) {
    const a = i * segments + j + 1;
    const b = i * segments + ((j + 1) % segments) + 1;
    if (i === 12 && j === 0) out.push('usemtl Glass');
    out.push(`f ${a} ${b} ${b + segments}`, `f ${a} ${b + segments} ${a + segments}`);
  }
  return `${out.join('\n')}\n`;
}

export function gltfScene(nodes = 200): string {
  const r = rng(4);
  const f = (x: number): number => Number(x.toFixed(4));
  const doc = {
    asset: { version: '2.0', generator: 'Khronos glTF Blender I/O v4.5.48' },
    scene: 0,
    scenes: [{ name: 'Scene', nodes: Array.from({ length: nodes }, (_, i) => i) }],
    nodes: Array.from({ length: nodes }, (_, i) => ({ name: `Panel.${pad(i, 3)}`, mesh: i % 3, translation: [f(r() * 40 - 20), f(r() * 8), f(r() * 40 - 20)], rotation: [0, f(r()), 0, f(r())], scale: [1, 1, 1] })),
    meshes: ['Hull', 'Wing', 'Canopy'].map((name, i) => ({ name, primitives: [{ attributes: { POSITION: i * 2 }, indices: i * 2 + 1, material: i === 2 ? 7 : i }] })),
    materials: [{ name: 'HullPaint' }, { name: 'Glass' }],
    accessors: Array.from({ length: 6 }, (_, i) => (i % 2 === 0 ? { bufferView: i, componentType: 5126, count: 4200 + i, type: 'VEC3', min: [-2.5, 0, -7.25], max: [2.5, 1.75, 7.25] } : { bufferView: i, componentType: 5123, count: 18000, type: 'SCALAR' })),
    bufferViews: Array.from({ length: 6 }, (_, i) => ({ buffer: 0, byteOffset: i * 50400, byteLength: 50400 })),
    buffers: [{ byteLength: 302400, uri: 'hero.bin' }],
  };
  return JSON.stringify(doc, null, 1);
}

/** 800 records with one failed job and one malformed record. */
export function apiJson(items = 800): string {
  const r = rng(5);
  return JSON.stringify(
    Array.from({ length: items }, (_, i) => {
      const base = { id: i + 1, job: `render-${pad(i, 3)}`, ms: Math.floor(r() * 900), status: 'done' };
      if (i === 411) return { ...base, status: 'crashed' };
      if (i === 640) return { id: i + 1, job: null, ms: -1 };
      return base;
    }),
  );
}

export const failingOutput = (attempt: number): string =>
  `[${pad(9 + Math.floor(attempt / 6), 2)}:${pad((attempt * 7) % 60, 2)}:11] building hero scene\n` +
  `THREE.WebGLProgram: Shader Error 0 - VALIDATE_STATUS false\nERROR: 0:412: 'iorLevel' : undeclared identifier\n` +
  `Error: render failed after ${1200 + attempt * 13}ms\n    at renderFrame (/workspace/scripts/render.mjs:88:11)\n`;

/** 2KB of ordinary output that must come through byte for byte. */
export const smallOutput = (): string => Array.from({ length: 40 }, (_, i) => `src/components/panel-${pad(i, 2)}.tsx  ${pad(i * 37, 5)} bytes  ok`).join('\n').padEnd(2048, ' ');

const TASK = [
  'Build the interactive hero scene overnight: load hero.gltf, add the fresnel shader, render 64 frames headless and wire it into the landing page.',
  'Never change the public API of src/scene/index.ts.',
  'Do not add new npm dependencies.',
  'Only commit when the tests pass.',
].join('\n');

/** A nine-hour unattended 3D session with the failure modes people actually hit. */
export function overnightTranscript(): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  const r = rng(6);
  const start = Date.UTC(2026, 10, 14, 22, 0, 0);
  const sessionId = '0b5e3c1a-0000-4000-8000-00000000f01d';
  let clock = 0;
  let turn = 0;
  let context = 31_000;
  const stamp = (): string => new Date(start + clock * 1000).toISOString();
  lines.push({ type: 'user', sessionId, timestamp: stamp(), message: { role: 'user', content: TASK } });

  const step = (name: string, input: Record<string, unknown>, output: string, isError = false, say = ''): void => {
    turn++;
    clock += 90 + Math.floor(r() * 200);
    const id = `toolu_${pad(turn, 5)}`;
    const out = 180 + Math.floor(r() * 500);
    const added = Math.ceil(output.length / 4) + 150;
    lines.push({
      type: 'assistant', sessionId, timestamp: stamp(),
      message: { id: `msg_${pad(turn, 5)}`, role: 'assistant', model: 'claude-opus-5-6', content: [...(say ? [{ type: 'text', text: say }] : []), { type: 'tool_use', id, name, input }], usage: { input_tokens: 3, cache_read_input_tokens: turn === 1 ? 0 : context, cache_creation_input_tokens: turn === 1 ? context : 600, output_tokens: out } },
    });
    context += added + 200;
    lines.push({ type: 'user', sessionId, timestamp: stamp(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: output, is_error: isError }] } });
  };
  const compact = (): void => {
    lines.push({ type: 'system', subtype: 'compact_boundary', sessionId, timestamp: stamp() });
    context = 38_000;
  };
  const bash = (command: string, output: string, isError = false): void => step('Bash', { command }, output, isError);
  const edit = (file: string, i: number): void => step('Edit', { file_path: file, old_string: `a${i}`, new_string: `b${i}` }, `The file ${file} has been updated.`);
  const config = JSON.stringify({ scene: 'hero', lights: Array.from({ length: 40 }, (_, i) => ({ id: i, pos: [i, 2, 1], lumens: 800 + i })) }, null, 2);
  const scene = Array.from({ length: 150 }, (_, i) => `export function part${i}(x: number): number { return x * ${i}; }`).join('\n');

  bash('ls -la', smallOutput().slice(0, 900));
  step('Read', { file_path: '/workspace/src/scene/index.ts' }, scene);
  bash('cat public/models/hero.obj', objMesh());
  step('Read', { file_path: '/workspace/public/models/hero.gltf' }, gltfScene());
  for (let i = 0; i < 22; i++) {
    edit(`/workspace/src/scene/${['shader', 'camera', 'lights'][i % 3]}.ts`, i);
    if (i % 4 === 0) bash('npm test 2>&1 | tail -n 60', testRun(60, 0));
    if (i % 6 === 0) step('Read', { file_path: '/workspace/config/scene.json' }, config);
  }
  bash('cat out/render.log | head -200', blenderLog(4).slice(0, 26_000));
  for (let i = 0; i < 14; i++) bash('node scripts/render.mjs --frame 23', `Exit code 1\n${failingOutput(i)}`, true);
  compact();
  for (let i = 0; i < 26; i++) {
    edit(`/workspace/src/page/${['hero', 'nav', 'footer'][i % 3]}.tsx`, 100 + i);
    if (i % 5 === 0) step('Read', { file_path: '/workspace/src/scene/index.ts' }, scene);
    if (i % 8 === 0) bash('curl -s localhost:3000/api/jobs', apiJson(260));
  }
  for (let i = 0; i < 4; i++) step('Edit', { file_path: '/workspace/src/page/hero.tsx', old_string: 'const q = 1;', new_string: 'const q = 2;' }, 'String to replace not found in file.', true);
  for (let i = 0; i < 9; i++) bash('npm run build', smallOutput().slice(0, 1400));
  // Seven quiet hours of steady work bring the clock to nine.
  const target = 9 * 3600 + 240;
  const wait = Math.max(0, target - clock - 12 * 190);
  clock += Math.floor(wait / 2);
  for (let i = 0; i < 12; i++) edit('/workspace/README.md', 200 + i);
  turn++;
  clock = target;
  lines.push({ type: 'assistant', sessionId, timestamp: stamp(), message: { id: 'msg_final', role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'text', text: 'The landing page is wired up. Frame 23 still fails to render: the fresnel shader references an undeclared iorLevel.' }], usage: { input_tokens: 3, cache_read_input_tokens: context, cache_creation_input_tokens: 400, output_tokens: 420 } } });
  return lines;
}
