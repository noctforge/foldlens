// Compares two FoldLens versions, and Claude Code without it, on the same sequence of tool results.
//   node scripts/compare.mjs [--ref GIT_REF] [--live] [--shell Bash|PowerShell] [--session FILE.jsonl]
// Both versions are installed with their own `init-cloud`, and a hook runs only if the matcher it installed
// covers the tool. --live sends everything through a real Claude Code that talks to a scripted API on this
// machine: no quota is used and no model decides anything, so it measures bytes and calls, not behaviour.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const { values: opt } = parseArgs({ options: { ref: { type: 'string', default: 'a104cd9' }, live: { type: 'boolean' }, shell: { type: 'string', default: 'PowerShell' }, session: { type: 'string' } } });
const temp = mkdtempSync(join(tmpdir(), 'foldlens-compare-'));
const size = (s) => Buffer.byteLength(s);
const median = (a) => a.toSorted((x, y) => x - y)[a.length >> 1] ?? 0;

/** @returns {{tool: string, input: object, text: string, structured?: boolean, exit?: number, group: string}[]} */
function load() {
  if (!opt.session) {
    const { calls } = JSON.parse(readFileSync(join(root, 'fixtures/blender-session.json'), 'utf8'));
    return calls.map((c) => ({ ...c, tool: c.tool === 'shell' ? opt.shell : c.tool, group: c.tool === 'shell' ? `${opt.shell}: ${c.input.command}` : c.tool }));
  }
  const uses = new Map();
  const out = [];
  for (const line of readFileSync(opt.session, 'utf8').split('\n')) {
    let l;
    try { l = JSON.parse(line); } catch { continue; }
    if (l.isSidechain || !Array.isArray(l.message?.content)) continue;
    for (const b of l.message.content) {
      if (b.type === 'tool_use') uses.set(b.id, b);
      const use = b.type === 'tool_result' ? uses.get(b.tool_use_id) : undefined;
      if (!use) continue;
      let text = typeof b.content === 'string' ? b.content : (b.content ?? []).map((x) => x.text ?? '').join('\n');
      if (use.name === 'Read') text = text.replace(/^ *\d+[\t→]/gm, '');
      out.push({ tool: use.name, input: use.input, text, exit: b.is_error ? 1 : 0, group: use.name });
    }
  }
  return out;
}
const calls = load();

function install(bundle, name) {
  const dir = join(temp, name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  if (bundle) execFileSync(process.execPath, [bundle, 'init-cloud'], { cwd: dir, stdio: 'ignore' });
  return dir;
}
const old = join(temp, 'old.mjs');
writeFileSync(old, execFileSync('git', ['show', `${opt.ref}:dist/foldlens.mjs`], { cwd: root, maxBuffer: 1 << 26 }));
const version = (b) => execFileSync(process.execPath, [b, '--version'], { encoding: 'utf8' }).trim();
const now = join(root, 'dist/foldlens.mjs');
const subjects = [
  { name: 'Claude Code alone', dir: install(null, 'alone') },
  { name: `FoldLens ${version(old)} (${opt.ref})`, dir: install(old, 'old') },
  { name: `FoldLens ${version(now)} (this tree)`, dir: install(now, 'new') },
];

/** What Claude Code hands to the hook, in the shapes measured with 2.1.358. */
function event(c, dir) {
  const base = { session_id: 'compare', cwd: dir, tool_name: c.tool, tool_input: c.input };
  if (c.exit) return { ...base, hook_event_name: 'PostToolUseFailure', error: `Exit code ${c.exit}\n${c.text}`, is_interrupt: false };
  const lines = c.text.split('\n').length;
  const response = /^(Bash|PowerShell)$/.test(c.tool) ? { stdout: c.text, stderr: '', interrupted: false, isImage: false }
    : c.tool === 'Read' ? { type: 'text', file: { filePath: c.input.file_path, content: c.text, numLines: lines, startLine: 1, totalLines: lines } }
    : c.structured ? JSON.stringify({ result: c.text }) : c.tool.startsWith('mcp__') ? [{ type: 'text', text: c.text }] : { result: c.text };
  return { ...base, hook_event_name: 'PostToolUse', tool_response: response };
}
const textOf = (r) => (typeof r === 'string' ? r : Array.isArray(r) ? r.map((b) => b.text ?? '').join('\n') : (r.stdout ?? r.file?.content ?? r.result ?? ''));

function replay(s) {
  let settings = {};
  try { settings = JSON.parse(readFileSync(join(s.dir, '.claude/settings.json'), 'utf8')).hooks; } catch { /* no hooks */ }
  const env = { ...process.env, CLAUDE_PROJECT_DIR: s.dir };
  delete env.FOLDLENS_HOME;
  s.shown = calls.map((c) => {
    const e = event(c, s.dir);
    const native = c.exit ? e.error : textOf(e.tool_response);
    if (!settings[e.hook_event_name]?.some((g) => new RegExp(`^(?:${g.matcher})$`).test(c.tool))) return { text: native, note: '', ms: 0 };
    const t = performance.now();
    const r = spawnSync(process.execPath, [join(s.dir, '.claude/hooks/foldlens/foldlens.mjs'), 'hook'], { input: JSON.stringify(e), env, encoding: 'utf8' });
    const ms = performance.now() - t;
    if (r.status !== 0) throw new Error(`hook exited with ${r.status}: ${r.stderr}`);
    const o = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
    return { text: o.updatedToolOutput === undefined ? native : textOf(o.updatedToolOutput), note: o.additionalContext ?? '', ms };
  });
}

/** One real Claude Code session per subject. The scripted API asks for the same calls every time. */
async function live(s) {
  const home = join(s.dir, '..', `${s.name.replace(/\W+/g, '-')}-home`);
  mkdirSync(home);
  const data = join(temp, 'calls.json');
  writeFileSync(data, JSON.stringify(calls));
  // Stands in for Blender: the n-th call gets the n-th recorded answer.
  const server = join(temp, 'mcp.mjs');
  writeFileSync(server, `import {readFileSync} from 'node:fs';import {createInterface} from 'node:readline';
const calls=JSON.parse(readFileSync(${JSON.stringify(data)},'utf8')).filter(c=>c.tool.startsWith('mcp__'));let n=0;
const names=[...new Set(calls.map(c=>c.tool.split('__')[2]))];
createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);if(m.id===undefined)return;const r=result=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
if(m.method==='initialize')r({protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'blender',version:'0'}});
else if(m.method==='tools/list')r({tools:names.map(name=>({name,inputSchema:{type:'object'},outputSchema:{type:'object',properties:{result:{type:'string'}},required:['result']}}))});
else if(m.method==='tools/call'){const c=calls[n++];r({content:[{type:'text',text:c.text}],...(c.structured?{structuredContent:{result:c.text}}:{})});}else r({});});`);
  writeFileSync(join(s.dir, 'mcp.json'), JSON.stringify({ mcpServers: { blender: { command: process.execPath, args: [server] } } }));
  // The command keeps its recorded text, so that signatures are real; `python` is a function or a script that replays.
  const bin = join(temp, 'bin');
  mkdirSync(bin, { recursive: true });
  const counter = join(s.dir, '.n');
  writeFileSync(counter, '0');
  writeFileSync(join(bin, 'python'), `#!${process.execPath}\nconst fs=require('fs');const f=process.cwd()+'/.n';const n=+fs.readFileSync(f,'utf8');fs.writeFileSync(f,String(n+1));process.stdout.write(JSON.parse(fs.readFileSync(${JSON.stringify(data)},'utf8')).filter(c=>!c.tool.startsWith('mcp__'))[n].text)`, { mode: 0o755 });
  let requests = 0;
  let last;
  const api = createServer((q, r) => {
    let body = '';
    q.on('data', (d) => (body += d));
    q.on('end', () => {
      if (!/\/messages(\?|$)/.test(q.url)) return r.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
      const o = JSON.parse(body);
      const step = o.messages.filter((m) => m.role === 'assistant').length;
      const c = o.tools?.length ? calls[step] : undefined;
      if (o.tools?.length) { requests++; last = o; }
      r.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type, d) => r.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
      send('message_start', { message: { id: `msg_${requests}`, type: 'message', role: 'assistant', model: o.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      send('content_block_start', { index: 0, content_block: c ? { type: 'tool_use', id: `toolu_${step}`, name: c.tool, input: {} } : { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: c ? { type: 'input_json_delta', partial_json: JSON.stringify(c.input) } : { type: 'text_delta', text: 'done' } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: c ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } });
      send('message_stop', {});
      r.end();
    });
  });
  await new Promise((ok) => api.listen(0, '127.0.0.1', ok));
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}`, ANTHROPIC_API_KEY: 'loopback-only', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ...(opt.shell === 'PowerShell' ? { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1', DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' } : {}) };
  const t = performance.now();
  const child = spawn('claude', ['-p', 'go', '--mcp-config', join(s.dir, 'mcp.json'), '--allowedTools', `${opt.shell} mcp__blender`], { cwd: s.dir, env, stdio: ['ignore', 'ignore', 'inherit'] });
  await new Promise((ok) => child.on('close', ok));
  s.seconds = (performance.now() - t) / 1000;
  api.close();
  const results = last.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'tool_result');
  if (results.length !== calls.length) throw new Error(`${s.name}: ${results.length} results for ${calls.length} calls`);
  s.shown = results.map((b) => ({ text: textOf(typeof b.content === 'string' ? b.content : b.content), note: '', ms: 0 }));
  s.requests = requests;
  s.body = size(JSON.stringify(last.messages));
}

/**
 * Quality: which lines are new or changed against the previous result of the same command or tool,
 * and how many of them can Claude read? In the result itself or, where that says it repeats an earlier
 * one, in what was shown before. Clock times and durations do not count.
 */
const norm = (l) => l.replace(/\d+:\d\d[:.]\d+(?:\.\d+)?|\d+\.\d{6,}/g, '<t>').trim();
const fresh = (() => {
  const before = new Map();
  return calls.map((c) => {
    const lines = c.text.split('\n').map(norm).filter(Boolean);
    const known = before.get(c.group) ?? new Set();
    before.set(c.group, new Set(lines));
    return lines.filter((l) => !known.has(l));
  });
})();
function visible(shown) {
  const context = new Set();
  const seen = shown.map((s, i) => {
    let text = s.text;
    try { text = JSON.parse(text).result ?? text; } catch { /* not wrapped */ }
    const lines = new Set(text.split('\n').flatMap((l) => [norm(l), norm(l.replace(/^[-+] /, ''))]));
    const repeat = /^\[FoldLens fl_\w+\] repeat: /.test(text);
    for (const l of lines) context.add(l);
    return fresh[i].filter((l) => (repeat ? context : lines).has(l)).length;
  });
  return seen.reduce((a, n) => a + n, 0) / fresh.reduce((a, l) => a + l.length, 0);
}

for (const s of subjects) await (opt.live ? live(s) : replay(s));
const total = (s) => s.shown.reduce((a, x) => a + size(x.text) + size(x.note), 0);
const pct = (a, b) => `${a === b ? '' : b < a ? '-' : '+'}${Math.abs(Math.round((1 - b / a) * 100))}%`;
const base = total(subjects[0]);
console.log(`${opt.live ? `Real Claude Code ${execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim()}, scripted API` : 'Hook processes, replayed'}; ${calls.length} tool calls; shell tool: ${opt.shell}\n`);
console.log('| | Results in context | Against alone | New or changed lines readable | Tool calls |' + (opt.live ? ' Requests | Messages in last request | Whole run |' : ' Hook, median | Hook, slowest |'));
console.log('|---|---:|---:|---:|---:|---:|---:|' + (opt.live ? '---:|' : ''));
for (const s of subjects) {
  const ms = s.shown.map((x) => x.ms).filter(Boolean);
  console.log(`| ${s.name} | ${total(s)} B | ${pct(base, total(s))} | ${(visible(s.shown) * 100).toFixed(1)}% | ${calls.length} |` + (opt.live ? ` ${s.requests} | ${s.body} B | ${s.seconds.toFixed(1)} s |` : ` ${median(ms).toFixed(0)} ms | ${Math.max(0, ...ms).toFixed(0)} ms |`));
}
const groups = [...new Set(calls.map((c) => c.group))];
console.log(`\n| Source | Calls | ${subjects.map((s) => s.name).join(' | ')} |\n|---|---:|${subjects.map(() => '---:|').join('')}`);
for (const g of groups) {
  const sum = (s) => s.shown.reduce((a, x, i) => a + (calls[i].group === g ? size(x.text) + size(x.note) : 0), 0);
  console.log(`| ${g} | ${calls.filter((c) => c.group === g).length} | ${subjects.map((s) => sum(s)).join(' | ')} |`);
}
if (process.env.SHOW) for (const [i, x] of subjects[2].shown.entries()) console.log(`\n--- ${i} ${calls[i].note ?? calls[i].tool}\n${x.text.slice(0, 1500)}`);
rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
