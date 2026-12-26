/**
 * The only file that knows Claude Code's hook JSON. Every field is treated as untrusted and
 * optional: an unknown shape yields null, and null always means "pass through".
 * Shapes verified against Claude Code 2.1.358.
 */
import { statSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { nativeShownBytes, PERSISTED_PREVIEW_BYTES } from '../core/native.ts';
import { inside, realPath, uniformPath } from '../core/platform.ts';
import { byteLen, SHELL_TOOL } from '../core/text.ts';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export type HookName = 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure' | 'PreCompact' | 'SessionStart' | 'Stop' | 'SessionEnd';
const HOOK_NAMES: readonly string[] = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'SessionStart', 'Stop', 'SessionEnd'];

export interface HookInput {
  event: HookName;
  sessionId: string;
  cwd: string | undefined;
  /** Set for calls made by a subagent, which has a context of its own. */
  agentId: string | undefined;
  transcriptPath: string | undefined;
  toolUseId: string | undefined;
  /** SessionStart source. */
  source: string | undefined;
  tool: ToolCall | null;
}

export interface ToolCall {
  name: string;
  /** 'bash' is any shell: on Windows Claude Code prefers its PowerShell tool, whose results look the same. */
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
  /** `text` was taken out of a JSON wrapper, so it is shorter than what Claude would be shown, with nothing left out. */
  unwrapped: boolean;
  /** Same shape as the tool's own response, with the text swapped. */
  rebuild(text: string): unknown;
}

const OWN_TOOL = /(?:^|__)fl_(?:exec|search|read|checkpoint|xray)$/;
/** Its output is folded already, but a repeat of it can still be shortened. */
const OWN_EXEC_TOOL = /(?:^|__)fl_exec$/;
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

/**
 * Servers built with FastMCP, blender-mcp among them, return text a second time as structured content,
 * and Claude Code then passes on `{"result":"…"}` with every quote and line break escaped.
 */
export function unwrapResult(text: string): string | null {
  if (!text.startsWith('{"result":"')) return null;
  try {
    const o: unknown = JSON.parse(text);
    return isObj(o) && Object.keys(o).length === 1 && typeof o['result'] === 'string' ? o['result'] : null;
  } catch {
    return null;
  }
}

const isText = (b: unknown): b is { type: 'text'; text: string } => isObj(b) && b['type'] === 'text' && typeof b['text'] === 'string';

function parseTool(o: Obj, event: HookName, transcriptPath: string | undefined, maxBytes: number): ToolCall | null {
  const name = str(o['tool_name']);
  if (!name) return null;
  const input = isObj(o['tool_input']) ? o['tool_input'] : {};
  const res = o['tool_response'];
  const kind: ToolCall['kind'] = OWN_TOOL.test(name) ? 'own' : SHELL_TOOL.test(name) ? 'bash' : name === 'Read' ? 'read' : EDIT_TOOLS.has(name) ? 'edit' : name.startsWith('mcp__') ? 'mcp' : 'other';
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
    unwrapped: false,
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
  } else if ((kind === 'mcp' || kind === 'own') && Array.isArray(res) && res.length > 0 && res.every(isText)) {
    call.text = (res as { text: string }[]).map((b) => b.text).join('\n');
    call.nativeBytes = nativeShownBytes(byteLen(call.text), 'mcp');
    call.persisted = call.nativeBytes < byteLen(call.text);
    call.replaceable = kind === 'mcp' || OWN_EXEC_TOOL.test(name);
    call.rebuild = (text) => [{ type: 'text', text }];
  } else if (kind === 'mcp' && Array.isArray(res) && res.some(isText)) {
    // Text next to a picture: only the longest text can be replaced, the rest stays as it is.
    const at = res.reduce<number>((best, b: unknown, i) => (isText(b) && (best < 0 || b.text.length > (res[best] as { text: string }).text.length) ? i : best), -1);
    call.text = (res[at] as { text: string }).text;
    call.nativeBytes = byteLen(call.text);
    // Claude Code spills by another rule when there is a picture, so stay below the limit.
    call.replaceable = nativeShownBytes(call.nativeBytes, 'mcp') === call.nativeBytes;
    call.rebuild = (text) => res.map((b: unknown, i) => (i === at ? { ...(b as object), text } : b));
  } else if ((kind === 'mcp' || kind === 'own') && typeof res === 'string') {
    const inner = unwrapResult(res);
    call.unwrapped = inner !== null;
    call.text = inner ?? res;
    call.nativeBytes = nativeShownBytes(byteLen(res), 'mcp');
    call.persisted = call.nativeBytes < byteLen(res);
    call.replaceable = kind === 'mcp' || OWN_EXEC_TOOL.test(name);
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
    agentId: str(o['agent_id']),
    transcriptPath,
    toolUseId: str(o['tool_use_id']),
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
  { event: 'PostToolUse', matcher: 'Bash|PowerShell|Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob|WebFetch|WebSearch|mcp__.*' },
  { event: 'PostToolUseFailure', matcher: 'Bash|PowerShell|Read|Edit|Write|MultiEdit|NotebookEdit|mcp__.*' },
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

