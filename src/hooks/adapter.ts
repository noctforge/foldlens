/**
 * The only file that knows Claude Code's hook JSON. Every field is treated as untrusted and
 * optional: an unknown shape yields null, and null always means "pass through".
 * Shapes verified against Claude Code 2.1.358.
 */
import { statSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { nativeShownBytes, PERSISTED_PREVIEW_BYTES } from '../core/native.ts';
import { inside, realPath, uniformPath } from '../core/platform.ts';
import { byteLen } from '../core/text.ts';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export type HookName = 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure' | 'PreCompact' | 'SessionStart' | 'Stop' | 'SessionEnd';
const HOOK_NAMES: readonly string[] = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'SessionStart', 'Stop', 'SessionEnd'];

export interface HookInput {
  event: HookName;
  sessionId: string;
  cwd: string | undefined;
  transcriptPath: string | undefined;
  /** SessionStart source. */
  source: string | undefined;
  tool: ToolCall | null;
}

export interface ToolCall {
  name: string;
  kind: 'bash' | 'read' | 'edit' | 'mcp' | 'own' | 'other';
  command: string | undefined;
  filePath: string | undefined;
  /** Identity of an edit, so that repeats can be recognised. */
  editKey: string | undefined;
  failed: boolean;
  interrupted: boolean;
  /** Text the tool produced; null when there is nothing foldable (images, partial reads, …). */
  text: string | null;
  nativeBytes: number;
  persisted: boolean;
  /** Can the result still be replaced? Failed calls cannot: Claude Code ignores it. */
  replaceable: boolean;
  /** Same shape as the tool's own response, with the text swapped. */
  rebuild(text: string): unknown;
}

const OWN_TOOL = /(?:^|__)fl_(?:exec|search|read|checkpoint|xray)$/;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** Reads the spill file only if it really is this session's tool-results file. */
function readPersisted(path: string, transcriptPath: string | undefined, maxBytes: number): string | null {
  if (!transcriptPath || basename(dirname(path)) !== 'tool-results') return null;
  try {
    const real = realPath(path);
    if (!inside(realPath(dirname(transcriptPath)), real, { exact: true })) return null;
    const st = statSync(real);
    return st.isFile() && st.size <= maxBytes ? readFileSync(real, 'utf8') : null;
  } catch {
    return null;
  }
}

function parseTool(o: Obj, event: HookName, transcriptPath: string | undefined, maxBytes: number): ToolCall | null {
  const name = str(o['tool_name']);
  if (!name) return null;
  const input = isObj(o['tool_input']) ? o['tool_input'] : {};
  const res = o['tool_response'];
  const kind: ToolCall['kind'] = OWN_TOOL.test(name) ? 'own' : name === 'Bash' ? 'bash' : name === 'Read' ? 'read' : EDIT_TOOLS.has(name) ? 'edit' : name.startsWith('mcp__') ? 'mcp' : 'other';
  const args = Array.isArray(input['args']) ? input['args'].filter((a) => typeof a === 'string').join(' ') : '';
  const command = kind === 'bash' ? str(input['command']) : kind === 'own' && str(input['cmd']) ? `${str(input['cmd'])} ${args}`.trim() : undefined;
  const target = kind === 'read' || kind === 'edit' ? (str(input['file_path']) ?? str(input['notebook_path'])) : undefined;
  const filePath = target === undefined ? undefined : uniformPath(target);
  const call: ToolCall = {
    name,
    kind,
    command,
    filePath,
    editKey: kind === 'edit' ? JSON.stringify([name, input]) : undefined,
    failed: event === 'PostToolUseFailure',
    interrupted: o['is_interrupt'] === true || (isObj(res) && res['interrupted'] === true),
    text: null,
    nativeBytes: 0,
    persisted: false,
    replaceable: false,
    rebuild: () => undefined,
  };

  if (event === 'PostToolUseFailure') {
    call.text = str(o['error']) ?? null;
    call.nativeBytes = byteLen(call.text ?? '');
    return call;
  }
  if (event !== 'PostToolUse') return call;

  if (kind === 'bash' && isObj(res) && typeof res['stdout'] === 'string' && res['isImage'] !== true) {
    const { persistedOutputPath, persistedOutputSize: _size, ...rest } = res;
    const stderr = str(res['stderr']) ?? '';
    let stdout = res['stdout'];
    if (typeof persistedOutputPath === 'string') {
      call.persisted = true;
      const full = readPersisted(persistedOutputPath, transcriptPath, maxBytes);
      call.nativeBytes = PERSISTED_PREVIEW_BYTES;
      call.replaceable = full !== null;
      stdout = full ?? stdout;
    }
    call.text = stderr.trim() === '' || call.persisted ? stdout : `${stdout}${stdout.endsWith('\n') || stdout === '' ? '' : '\n'}${stderr}`;
    if (!call.persisted) {
      call.nativeBytes = byteLen(call.text);
      call.replaceable = true;
    }
    call.rebuild = (text) => ({ ...rest, stdout: text, stderr: '' });
  } else if (kind === 'read' && isObj(res) && res['type'] === 'text' && isObj(res['file']) && typeof res['file']['content'] === 'string') {
    const file = res['file'];
    call.text = file['content'] as string;
    call.nativeBytes = byteLen(call.text);
    // An explicit range means the agent wants exactly those lines.
    call.replaceable = input['offset'] === undefined && input['limit'] === undefined && input['pages'] === undefined;
    call.rebuild = (text) => ({ ...res, file: { ...file, content: text, numLines: text.split('\n').length, startLine: 1 } });
  } else if ((kind === 'mcp' || kind === 'own') && Array.isArray(res) && res.length > 0 && res.every((b) => isObj(b) && b['type'] === 'text' && typeof b['text'] === 'string')) {
    call.text = (res as { text: string }[]).map((b) => b.text).join('\n');
    call.nativeBytes = nativeShownBytes(byteLen(call.text), 'mcp');
    call.persisted = call.nativeBytes < byteLen(call.text);
    call.replaceable = kind === 'mcp';
    call.rebuild = (text) => [{ type: 'text', text }];
  } else if ((kind === 'mcp' || kind === 'own') && typeof res === 'string') {
    call.text = res;
    call.nativeBytes = nativeShownBytes(byteLen(res), 'mcp');
    call.persisted = call.nativeBytes < byteLen(res);
    call.replaceable = kind === 'mcp';
    call.rebuild = (text) => text;
  } else if (kind === 'other' || kind === 'edit') {
    call.nativeBytes = res === undefined ? 0 : Math.min(byteLen(JSON.stringify(res) ?? ''), kind === 'edit' ? 400 : 1e9);
  }
  return call;
}

export function parseHookInput(raw: string, maxBytes: number): HookInput | null {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(o)) return null;
  const event = str(o['hook_event_name']);
  if (!event || !HOOK_NAMES.includes(event)) return null;
  const transcriptPath = str(o['transcript_path']);
  return {
    event: event as HookName,
    sessionId: str(o['session_id']) ?? 'unknown',
    cwd: str(o['cwd']),
    transcriptPath,
    source: str(o['source']),
    tool: event === 'PreToolUse' || event.startsWith('PostToolUse') ? parseTool(o, event as HookName, transcriptPath, maxBytes) : null,
  };
}

/** Empty string means "no opinion": Claude Code continues exactly as if FoldLens were absent. */
export function renderHookOutput(event: HookName, out: { updated?: unknown; context?: string | undefined }): string {
  if (out.updated === undefined && !out.context) return '';
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: event,
      ...(out.context ? { additionalContext: out.context } : {}),
      ...(out.updated !== undefined ? { updatedToolOutput: out.updated } : {}),
    },
  });
}

export const HOOK_EVENTS: { event: HookName; matcher?: string }[] = [
  { event: 'PostToolUse', matcher: 'Bash|Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob|WebFetch|WebSearch|mcp__.*' },
  { event: 'PostToolUseFailure', matcher: 'Bash|Read|Edit|Write|MultiEdit|NotebookEdit|mcp__.*' },
  { event: 'PreCompact' },
  { event: 'SessionStart' },
  { event: 'Stop' },
  { event: 'SessionEnd' },
];

/** Exec form: `command` is spawned directly with `args`, so no shell ever parses a path or value. */
export function hookSettings(bundlePath: string): Record<string, unknown[]> {
  return Object.fromEntries(
    HOOK_EVENTS.map(({ event, matcher }) => [
      event,
      [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: 'node', args: [bundlePath, 'hook'], timeout: 10 }] }],
    ]),
  );
}

