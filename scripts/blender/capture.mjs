// Records fixtures/blender-session.json: what a real Blender answers in one scripted working session.
// Needs two Python environments, because their dependencies differ. BPY_PYTHON: python of one with `pip install
// bpy==5.3.1`. MCP_BIN: the blender-mcp program of one with `pip install blender-mcp==2.0.0`.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const here = import.meta.dirname;
const { BPY_PYTHON, MCP_BIN } = process.env;
const dir = mkdtempSync(join(tmpdir(), 'ship-'));
const params = { hull_length: 2.4, hull_roughness: 0.35, wing_span: 1.6, panels: 12, key_energy: 3, lens: 50 };
const save = (p) => writeFileSync(join(dir, 'params.json'), JSON.stringify(Object.assign(params, p)));
save({});

const bridge = spawn(BPY_PYTHON, [join(here, 'bridge.py')], { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((ok) => bridge.stdout.once('data', ok));
const server = spawn(MCP_BIN, [], { cwd: dir, env: { ...process.env, DISABLE_TELEMETRY: 'true' }, stdio: ['pipe', 'pipe', 'ignore'] });
const waiting = new Map();
createInterface({ input: server.stdout }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.id !== undefined && (m.result || m.error)) waiting.get(m.id)?.(m);
});
let id = 0;
const rpc = (method, p) => new Promise((ok) => (waiting.set(++id, ok), server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: p })}\n`)));
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'capture', version: '1' } });
server.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');

const calls = [];
const clean = (s) => s.replaceAll(dir, '/work/ship').replaceAll(here, '/work/ship').replace(/\/[^\s"']*\/site-packages/g, '/opt/blender/site-packages');
async function mcp(tool, input, note, recorded = input) {
  const r = (await rpc('tools/call', { name: tool, arguments: input })).result;
  if (r.content.some((c) => c.type !== 'text')) throw new Error(`${tool}: only text is recorded`);
  calls.push({ tool: `mcp__blender__${tool}`, input: recorded, note, text: clean(r.content.map((c) => c.text).join('\n')), structured: r.structuredContent !== undefined });
}
function shell(mode, note) {
  const r = spawnSync(BPY_PYTHON, [join(here, 'hero.py'), mode], { cwd: dir, encoding: 'utf8' });
  calls.push({ tool: 'shell', input: { command: `python hero.py ${mode}` }, note, text: clean(r.stdout + r.stderr).trimEnd(), exit: r.status });
}
/** The functions of hero.py, run inside the live Blender. */
const hero = readFileSync(join(here, 'hero.py'), 'utf8').split('\nmode = sys.argv[1]')[0].replace('HERE = os.getcwd()', `HERE = ${JSON.stringify(dir)}`);
const code = (body, note) => mcp('execute_blender_code', { code: `${hero}\n${body}` }, note, { code: body });
const scene = (note) => mcp('get_scene_info', { fields: ['location', 'size', 'rotation', 'materials', 'modifiers', 'topology'], limit: 60 }, note);

await code('build(); report()', 'first build');
await scene('look around');
await code('inspect()', 'full dump');
const tweaks = [{ wing_span: 1.9 }, { hull_roughness: 0.22 }, { key_energy: 4.5 }, { lens: 35 }, { hull_length: 2.8 }, { wing_span: 1.7, key_energy: 4 }];
for (const [i, t] of tweaks.entries()) {
  save(t);
  const what = Object.entries(t).map(([k, v]) => `${k}=${v}`).join(' ');
  await code('build(); report()', `set ${what}`);
  await scene(`check after ${what}`);
  if (i % 2 === 1) await code('inspect()', `full dump after ${what}`);
  if (i === 2) for (let n = 0; n < 3; n++) await code('bpy.data.materials["HullPain"].roughness = 0.2', 'typo in a material name');
}
await code('inspect()', 'the same dump again, nothing changed');
save({});
shell('build', 'the same scene from the command line');
shell('inspect', 'dump of the saved file');
shell('export', 'glTF export');
shell('render', 'preview');
save({ hull_roughness: 0.3 });
for (const m of ['build', 'inspect', 'export', 'render']) shell(m, 'after hull_roughness=0.3');
shell('inspect', 'again, nothing changed');

writeFileSync(join(here, '../../fixtures/blender-session.json'), `${JSON.stringify({ about: 'Recorded by scripts/blender/capture.mjs: real answers of blender-mcp 2.0.0 and Blender 5.3.1 to a scripted session. The choice of calls is ours, the answers are not.', calls }, null, 1)}\n`);
for (const c of calls) console.log(c.tool, c.note, c.text.length, c.exit ?? '');
server.kill();
bridge.kill();
