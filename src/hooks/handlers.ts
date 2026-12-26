import { join } from 'node:path';
import { checkpointFor, errorClass } from '../checkpoint/index.ts';
import { loadConfig, type Config } from '../core/config.ts';
import { redact } from '../core/redact.ts';
import { byteLen, commandSignature, errorHash, isSourceFile, looksFailed, sanitizeInline, shortHash } from '../core/text.ts';
import { contextTokens, type TranscriptLine } from '../core/transcript.ts';
import { foldAndArchive, type FoldResult } from '../folders/index.ts';
import type { FolderName } from '../folders/types.ts';
import { DROPIN_FILE, hasDropIn, projectDirFrom, real, runningAsDropIn } from '../store/paths.ts';
import { parseJsonl, readTail, Store, type SessionEvent, type ToolEvent } from '../store/store.ts';
import { evaluate } from '../watchdog/index.ts';
import { parseHookInput, renderHookOutput, type HookInput, type ToolCall } from './adapter.ts';

const CTX_SAMPLE_EVERY = 20;
const OWN_COMMAND = /foldlens(?:\.mjs)?["']?\s+(?:read|search|exec|xray|checkpoint|doctor|bench)\b/;
const VIEW_COMMAND = /^(?:cat|bat|head|tail|sed -n|less|nl)\s/;

/** Read-tool folding is opt-in by file type: anything the agent may be about to edit passes through. */
const READ_RULES: { ext: RegExp; min: number; allow: FolderName[] }[] = [
  { ext: /\.(?:gltf|stl|ply|obj)$/i, min: 0, allow: ['geometry-asset'] },
  { ext: /\.svg$/i, min: 8192, allow: ['geometry-asset'] },
  { ext: /\.(?:json|jsonl|ndjson|geojson)$/i, min: 16_384, allow: ['geometry-asset', 'json', 'server-log'] },
  { ext: /\.(?:log|out|err|trace)(?:\.\d+)?$/i, min: 0, allow: ['test-runner', 'server-log', 'build-log', 'generic', 'json'] },
];

/** Cloud has no MCP server, so the recall hint has to be a command that works from the repo root. */
export function recallHint(projectDir: string, cwd: string | undefined): (id: string) => string {
  if (!runningAsDropIn(projectDir)) return (id) => `fl_read id=${id} lines=1-120 (or fl_search)`;
  const atRoot = cwd === undefined || real(cwd) === real(projectDir);
  const file = atRoot ? DROPIN_FILE : join(projectDir, DROPIN_FILE);
  const quoted = /^[\w@%+=:,./-]+$/.test(file) ? file : `'${file.replaceAll("'", `'\\''`)}'`;
  return (id) => `node ${quoted} read ${id} --lines 1-120 (or --grep TEXT)`;
}

function sampleContext(transcriptPath: string | undefined): number | undefined {
  if (!transcriptPath) return undefined;
  const last = parseJsonl<TranscriptLine>(readTail(transcriptPath, 256 * 1024)).findLast((l) => l.type === 'assistant' && !l.isSidechain && l.message?.usage);
  return last ? contextTokens(last.message!.usage!) : undefined;
}

function fold(call: ToolCall, signature: string, command: string | undefined, cfg: Config, store: Store, recall: (id: string) => string): FoldResult | null {
  if (!call.replaceable || call.text === null || byteLen(call.text) < cfg.thresholdBytes) return null;
  if (command && OWN_COMMAND.test(command)) return null;
  const base = { text: call.text, signature, command, filePath: call.filePath, nativeBytes: call.nativeBytes, persisted: call.persisted, recall };
  if (call.kind !== 'read') return foldAndArchive(base, cfg, store);
  const path = call.filePath ?? '';
  const rule = isSourceFile(path) ? undefined : READ_RULES.find((r) => r.ext.test(path));
  return rule ? foldAndArchive({ ...base, minBytes: rule.min, allow: rule.allow }, cfg, store) : null;
}

function onToolResult(input: HookInput, call: ToolCall, cfg: Config, store: Store, projectDir: string): string {
  // Redact before deriving anything: signatures mask digits, which would hide a key from the redactor.
  const command = call.command === undefined ? undefined : redact(call.command);
  const signature = command !== undefined ? commandSignature(command) : call.filePath ? `${call.name} ${call.filePath}` : call.name;
  const recall = recallHint(projectDir, input.cwd);

  let folded: FoldResult | null = null;
  try {
    folded = fold(call, signature, command, cfg, store, recall);
  } catch (error) {
    // The original output still reaches Claude; only the saving is lost.
    store.logError('fold', error);
  }

  const text = call.text ?? '';
  const isView = command !== undefined && VIEW_COMMAND.test(signature);
  const failed = call.failed || ((call.kind === 'bash' || call.kind === 'own') && !isView && looksFailed(text));
  const file = call.filePath ?? (isView && !failed ? signature : undefined);
  const history = store.events(input.sessionId);
  const sampledRecently = history.slice(-CTX_SAMPLE_EVERY).some((e) => e.e === 'tool' && e.ctx !== undefined);
  const ctx = sampledRecently ? undefined : sampleContext(input.transcriptPath);
  const ec = failed ? errorClass(text) : undefined;
  const event: ToolEvent = {
    e: 'tool',
    t: Date.now(),
    n: call.name,
    s: signature,
    ok: !failed,
    raw: byteLen(text) || call.nativeBytes,
    nat: call.nativeBytes,
    out: folded?.bytes ?? call.nativeBytes,
    ...(failed && !call.interrupted ? { h: errorHash(redact(text), signature) } : {}),
    ...(file && text !== '' && !call.editKey ? { c: shortHash(text) } : {}),
    ...(call.editKey ? { eh: shortHash(call.editKey) } : {}),
    ...(file ? { f: file } : {}),
    ...(folded ? { id: folded.id, fd: folded.folder } : {}),
    ...(ec ? { ec } : {}),
    ...(ctx !== undefined ? { ctx } : {}),
  };
  store.appendEvent(input.sessionId, event);

  const events: SessionEvent[] = [...history, event];
  const quota = store.alertCount(input.sessionId) < cfg.maxAlertsPerSession;
  let advice = (quota ? evaluate(events, cfg) : null) as { key: string; kind: string; text: string } | null;
  if (quota && !advice && call.failed && command && /\[\d+ characters truncated\]/.test(text) && !events.some((e) => e.e === 'alert' && e.kind === 'hint')) {
    const how = runningAsDropIn(projectDir) ? `\`node ${DROPIN_FILE} exec -- <command>\`` : 'the fl_exec tool';
    advice = { key: 'hint:truncated', kind: 'hint', text: `FoldLens: Claude Code cut the middle out of this failed output. Running it through ${how} returns every failure with the noise folded.` };
  }
  if (advice) store.appendEvent(input.sessionId, { e: 'alert', t: Date.now(), k: advice.key, kind: advice.kind, bytes: byteLen(advice.text) });
  return renderHookOutput(input.event, { updated: folded ? call.rebuild(folded.text) : undefined, context: advice?.text });
}

/** Optional and advisory only: never allows, denies or rewrites a call. Not registered by default. */
function onPreToolUse(input: HookInput, call: ToolCall, cfg: Config, store: Store): string {
  if (!call.command || store.alertCount(input.sessionId) >= cfg.maxAlertsPerSession) return '';
  const signature = commandSignature(redact(call.command));
  const events = store.events(input.sessionId);
  const last = events.findLastIndex((e) => e.e === 'tool' && e.s === signature);
  const prev = events[last];
  if (prev?.e !== 'tool' || prev.ok || events.slice(last).some((e) => e.e === 'tool' && e.eh)) return '';
  const count = events.filter((e) => e.e === 'tool' && !e.ok && e.h === prev.h).length;
  // The failure itself was already reported at the threshold; speak up once more if that was ignored.
  const key = `pre:${prev.h}`;
  if (count < cfg.loopThreshold + 2 || events.some((e) => e.e === 'alert' && e.k === key)) return '';
  const text = `FoldLens: \`${sanitizeInline(signature, 90)}\` already failed ${count} times with the same error and nothing was edited since.`;
  store.appendEvent(input.sessionId, { e: 'alert', t: Date.now(), k: key, kind: 'repeat-failure', bytes: byteLen(text) });
  return renderHookOutput('PreToolUse', { context: text });
}

function summarise(store: Store, sessionId: string): void {
  const events = store.events(sessionId, 4 << 20);
  const tools = events.filter((e): e is ToolEvent => e.e === 'tool');
  if (tools.length === 0) return;
  const last = events.at(-1);
  if (last?.e === 'summary') return;
  store.appendEvent(sessionId, {
    e: 'summary',
    t: Date.now(),
    tools: tools.length,
    folds: tools.filter((e) => e.id).length,
    saved: tools.reduce((a, e) => a + e.nat - e.out, 0),
    failures: tools.filter((e) => !e.ok).length,
    alerts: events.filter((e) => e.e === 'alert').length,
  });
}

/** Returns what to print. Throws freely: runHook turns any failure into a silent pass-through. */
export function handleHook(raw: string): string {
  const cfgBytes = 8 * 1024 * 1024;
  const input = parseHookInput(raw, cfgBytes);
  if (!input) return '';
  const projectDir = projectDirFrom(input.cwd);
  // Plugin and committed drop-in both active on a laptop: the drop-in wins, nothing runs twice.
  if (hasDropIn(projectDir) && !runningAsDropIn(projectDir)) return '';
  const store = Store.forProject(projectDir);
  try {
    const { config } = loadConfig(projectDir);
    switch (input.event) {
      case 'PostToolUse':
      case 'PostToolUseFailure':
        return input.tool ? onToolResult(input, input.tool, config, store, projectDir) : '';
      case 'PreToolUse':
        return input.tool ? onPreToolUse(input, input.tool, config, store) : '';
      case 'PreCompact':
        store.writeCheckpoint(input.sessionId, checkpointFor(store, input.sessionId, input.transcriptPath, `read with ${recallHint(projectDir, input.cwd)('ID')}`));
        return '';
      case 'SessionStart': {
        if (input.source !== 'compact') {
          if (config.retentionDays > 0) store.prune(config.retentionDays);
          return '';
        }
        store.appendEvent(input.sessionId, { e: 'compact', t: Date.now() });
        return renderHookOutput('SessionStart', { context: store.readCheckpoint(input.sessionId) ?? undefined });
      }
      case 'Stop':
      case 'SessionEnd':
        summarise(store, input.sessionId);
        return '';
    }
  } catch (error) {
    store.logError(`hook:${input.event}`, error);
    return '';
  }
}
