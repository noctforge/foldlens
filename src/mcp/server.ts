import { createInterface } from 'node:readline';
import { checkpointFor } from '../checkpoint/index.ts';
import { execFolded } from '../cli/exec.ts';
import { readArchive, searchArchives } from '../cli/recall.ts';
import { loadConfig } from '../core/config.ts';
import { VERSION } from '../core/version.ts';
import { projectDirFrom } from '../store/paths.ts';
import { Store } from '../store/store.ts';
import { analyze } from '../xray/analyze.ts';
import { findTranscript, loadSession } from '../xray/model.ts';
import { renderText } from '../xray/render.ts';

const s = { type: 'string' } as const;
const n = { type: 'number' } as const;

/** Fixed for the life of the process: a tool list that changes mid-session would bust the cache. */
export const TOOLS = Object.freeze([
  { name: 'fl_exec', description: 'Run a program (no shell) and return folded output. Best for noisy or failing builds and tests.', inputSchema: { type: 'object', properties: { cmd: s, args: { type: 'array', items: s }, timeout_s: n }, required: ['cmd'] } },
  { name: 'fl_search', description: 'Search archived full outputs.', inputSchema: { type: 'object', properties: { query: s, id: s, limit: n }, required: ['query'] } },
  { name: 'fl_read', description: 'Read lines of an archived output.', inputSchema: { type: 'object', properties: { id: s, lines: { type: 'string', description: 'e.g. 40-120' }, grep: s }, required: ['id'] } },
  { name: 'fl_checkpoint', description: 'Save a note that survives compaction, or show the checkpoint.', inputSchema: { type: 'object', properties: { note: s } } },
  { name: 'fl_xray', description: 'Report where this session spent its quota.', inputSchema: { type: 'object', properties: {} } },
]);

type Args = Record<string, unknown>;
const optStr = (a: Args, k: string): string | undefined => {
  if (a[k] === undefined || a[k] === null) return undefined;
  if (typeof a[k] !== 'string') throw new Error(`${k} must be a string`);
  return a[k];
};
const reqStr = (a: Args, k: string): string => {
  const v = optStr(a, k);
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const optNum = (a: Args, k: string): number | undefined => (typeof a[k] === 'number' && Number.isFinite(a[k]) ? a[k] : undefined);

export async function callTool(name: string, args: Args, projectDir: string): Promise<string> {
  const store = Store.forProject(projectDir);
  const { config } = loadConfig(projectDir);
  switch (name) {
    case 'fl_exec': {
      const list = args['args'] ?? [];
      if (!Array.isArray(list) || !list.every((x): x is string => typeof x === 'string')) throw new Error('args must be an array of strings');
      const timeoutMs = Math.min(Math.max(optNum(args, 'timeout_s') ?? 600, 1), 3600) * 1000;
      const r = await execFolded({ cmd: reqStr(args, 'cmd'), args: list, cwd: projectDir, timeoutMs, cfg: config, store, recall: (id) => `fl_read id=${id} lines=1-120 (or fl_search)` });
      return r.text;
    }
    case 'fl_search':
      return searchArchives(store, reqStr(args, 'query'), { id: optStr(args, 'id'), limit: optNum(args, 'limit') });
    case 'fl_read':
      return readArchive(store, reqStr(args, 'id'), { lines: optStr(args, 'lines'), grep: optStr(args, 'grep') });
    case 'fl_checkpoint': {
      const note = optStr(args, 'note');
      if (note) {
        store.addNote(note);
        return 'saved; it will be restored after compaction';
      }
      const session = store.sessions()[0]?.id;
      return session ? checkpointFor(store, session, findTranscript(projectDir) ?? undefined, 'fl_read') : 'no session recorded yet';
    }
    case 'fl_xray':
      return renderText(analyze(loadSession(undefined, projectDir, store), config));
    default:
      throw new Error(`unknown tool ${name.slice(0, 40)}`);
  }
}

interface Rpc {
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export async function handleRpc(msg: Rpc, projectDir: string): Promise<object | null> {
  if (msg.id === undefined || msg.id === null) return null; // notification
  const ok = (result: unknown): object => ({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.['protocolVersion'] ?? '');
      return ok({ protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: 'foldlens', version: VERSION } });
    }
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      const args = msg.params?.['arguments'];
      try {
        const text = await callTool(String(msg.params?.['name']), (typeof args === 'object' && args !== null ? args : {}) as Args, projectDir);
        return ok({ content: [{ type: 'text', text }] });
      } catch (error) {
        return ok({ content: [{ type: 'text', text: `FoldLens: ${error instanceof Error ? error.message : String(error)}` }], isError: true });
      }
    }
    default:
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } };
  }
}

export function serveMcp(): void {
  const projectDir = projectDirFrom();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (line.trim() === '') return;
    let msg: Rpc;
    try {
      msg = JSON.parse(line) as Rpc;
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`);
      return;
    }
    void handleRpc(msg, projectDir).then((r) => r && process.stdout.write(`${JSON.stringify(r)}\n`));
  });
}
