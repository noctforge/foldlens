import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseBatchHeader } from '../batch/index.ts';
import { checkpointFor, errorClass } from '../checkpoint/index.ts';
import { loadConfig, type Config } from '../core/config.ts';
import { inside, uniformPath } from '../core/platform.ts';
import { redact } from '../core/redact.ts';
import { byteLen, cleanTerminal, commandSignature, errorHash, isSourceFile, looksFailed, sanitizeInline, shortHash, showsSource } from '../core/text.ts';
import { blocksOf, contextTokens, onCurrentBranch, type TranscriptLine } from '../core/transcript.ts';
import { foldAndArchive, FOLDERS, type FoldResult } from '../folders/index.ts';
import { compactJsonIndent, listChanges, MAX_DIFF_BYTES, MAX_VIEW_BYTES, recentBases, repeatPolicy, samePointer, splitJson, withoutHeaders, type View } from '../folders/repeat.ts';
import type { FolderName } from '../folders/types.ts';
import { handoff, hasState } from '../handoff/index.ts';
import { markFixed, recordFailure } from '../ledger/index.ts';
import { archiveId, DROPIN_FILE, hasDropIn, projectDirFrom, real, runningAsDropIn } from '../store/paths.ts';
import { parseJsonl, readTail, Store, type SessionEvent, type ToolEvent } from '../store/store.ts';
import { evaluate } from '../watchdog/index.ts';
import { parseHookInput, renderHookOutput, type HookInput, type ToolCall } from './adapter.ts';

const CTX_SAMPLE_EVERY = 20;
const OWN_COMMAND = /foldlens(?:\.mjs)?["']?\s+(read|search|exec|batch|ledger|handoff|xray|checkpoint|doctor|bench|blender-query)\b/;
const BATCH_COMMAND = /^(?:node(?:\.exe)? )?(?:"[^"]*foldlens(?:\.mjs)?"|'[^']*foldlens(?:\.mjs)?'|[^\s"'|;&]*foldlens(?:\.mjs)?) batch\b/;
/** Many MCP servers, blender-mcp among them, report a failure as an ordinary result. */
const MCP_ERROR = /^Error\b[^\n]{0,80}:/;
const VIEW_COMMAND = /^(?:cat|bat|head|tail|sed -n|less|nl|Get-Content|gc|type)\s/i;

const UNWRAP_MIN_SAVED = 32;
const DATA_GENERIC_MIN = 16_384;
const DATA_LINE = /^\s*(?:"[^"]*": ?.*|[[\]{}]+,?|-?[\d.e+-]+,?|"[^"]*",?)$/;
/** Mostly the lines of an indented JSON document, whatever is printed around it. */
const looksLikeData = (text: string): boolean => {
  const lines = text.split('\n');
  return lines.filter((l) => DATA_LINE.test(l)).length > lines.length * 0.7;
};
const SPECIFIC: FolderName[] = FOLDERS.map((f) => f.name).filter((n) => n !== 'generic');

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
  // Forward slashes: Claude runs this in Git Bash or in PowerShell, and Node accepts them in both.
  const file = atRoot ? DROPIN_FILE : uniformPath(join(projectDir, DROPIN_FILE));
  const quoted = /^[\w@%+=:,./-]+$/.test(file) ? file : `'${file.replaceAll("'", `'\\''`)}'`;
  return (id) => `node ${quoted} read ${id} --lines 1-120 (or --grep TEXT)`;
}

/** STATE.md is read from the repo root by another session, so the short form of the hint will do. */
export const stateRecall = (projectDir: string): string => (runningAsDropIn(projectDir) ? `node ${DROPIN_FILE} read ID` : 'fl_read id=ID, or foldlens read ID');

function sampleContext(transcriptPath: string | undefined): number | undefined {
  if (!transcriptPath) return undefined;
  const last = parseJsonl<TranscriptLine>(readTail(transcriptPath, 256 * 1024)).findLast((l) => l.type === 'assistant' && !l.isSidechain && l.message?.usage);
  return last ? contextTokens(last.message!.usage!) : undefined;
}

function fold(call: ToolCall, signature: string, command: string | undefined, cfg: Config, store: Store, recall: (id: string) => string): FoldResult | null {
  if (!call.replaceable || call.kind === 'own' || call.text === null || byteLen(call.text) < cfg.thresholdBytes) return null;
  if (command && OWN_COMMAND.test(command)) return null;
  // An answer or a dump that Claude asked for is not noise: a head and a tail would lose it and cost another call.
  const generic = byteLen(call.text) >= DATA_GENERIC_MIN || (call.kind !== 'mcp' && !looksLikeData(call.text));
  const base = { text: call.text, signature, command, filePath: call.filePath, nativeBytes: call.nativeBytes, persisted: call.persisted, recall };
  if (call.kind !== 'read') return foldAndArchive({ ...base, ...(generic ? {} : { allow: SPECIFIC }) }, cfg, store);
  const path = call.filePath ?? '';
  const rule = isSourceFile(path) ? undefined : READ_RULES.find((r) => r.ext.test(path));
  return rule ? foldAndArchive({ ...base, minBytes: rule.min, allow: rule.allow }, cfg, store) : null;
}

interface Repeat {
  /** Id of the full output, for any result that may be compared. */
  src?: string;
  /** Hash of the view, if this result is shown in full or as a fold and can serve as a base. */
  view?: string;
  /** The shortened text, if an earlier result is close enough. */
  shown?: { id: string; text: string };
  reconstructed?: string;
  rid?: string;
  parent?: string;
}

const comparable = (text: string): string => splitJson(cleanTerminal(text));

/** What Claude is about to see, if it may be compared at all. */
function viewOf(call: ToolCall, command: string | undefined, own: string | undefined, folded: FoldResult | null, store: Store): View | null {
  if (folded) return { text: withoutHeaders(folded.text), id: folded.id, folded: true, size: folded.bytes };
  if (!call.replaceable || call.persisted || call.text === null || byteLen(call.text) > MAX_VIEW_BYTES) return null;
  if (call.kind === 'read') {
    const path = call.filePath ?? '';
    if (isSourceFile(path) || !READ_RULES.some((r) => r.ext.test(path))) return null;
  }
  if (own !== undefined && own !== 'exec') return null;
  if (command !== undefined && showsSource(command)) return null;
  // The view shows a secret as it is, the stored copy cannot: a change in it would go unnoticed.
  if (redact(call.text) !== call.text) return null;
  const text = comparable(call.text);
  // `foldlens exec` has folded and archived its output itself, right below the exit code.
  const inner = own === 'exec' || call.kind === 'own' ? /^\[exit \d+\]\n(?:\[[^\n]*\]\n)?\[FoldLens (fl_[a-f0-9]{12})\]/.exec(text)?.[1] : undefined;
  if (inner && store.getArchive(inner) !== null) return { text: withoutHeaders(text), id: inner, folded: true, size: call.nativeBytes };
  return { text, id: archiveId(call.text), folded: false, size: call.nativeBytes };
}

function repeat(input: HookInput, call: ToolCall, signature: string, command: string | undefined, own: string | undefined, folded: FoldResult | null, history: SessionEvent[], cfg: Config, store: Store, recall: (id: string) => string): Repeat {
  if (cfg.repeatWindow === 0) return {};
  const now = viewOf(call, command, own, folded, store);
  if (!now) return {};
  // A short structured response can still pay off as an exact pointer. Never use
  // approximate deltas below the normal threshold, with a separately configured exact-MCP minimum.
  const smallExact = !now.folded && call.kind === 'mcp' && call.unwrapped
    && cfg.repeatExactMcpMinBytes > 0 && now.size >= cfg.repeatExactMcpMinBytes && now.size < cfg.repeatMinBytes;
  if (!now.folded && now.size < cfg.repeatMinBytes && !smallExact) return {};
  const agent = input.agentId ? shortHash(input.agentId) : undefined;
  const key = `repeat ${signature}`;
  const guards = store.guardEvents();
  const policy = repeatPolicy(guards, key);
  // Chained deltas are useful for multi-purpose MCP tools and structured shell data.
  const allowDeltas = call.kind === 'mcp' || looksLikeData(now.text);
  const transcript = input.transcriptPath && !input.agentId ? parseJsonl<TranscriptLine>(readTail(input.transcriptPath, 4 << 20)) : [];
  // With a transcript available, an unlocatable prior call is not a dependable reference.
  const recordedUses = new Set(transcript.filter((l) => l.type === 'assistant' && !l.isSidechain).flatMap(blocksOf).map((b) => b.id).filter(Boolean));
  const visibility = new Map<string, boolean>();
  const visible = (e: ToolEvent): boolean => {
    if (!input.transcriptPath || input.agentId) return true;
    if (!e.u) return false;
    if (!visibility.has(e.u)) visibility.set(e.u, recordedUses.has(e.u) && onCurrentBranch(transcript, e.u));
    return visibility.get(e.u)!;
  };
  const all = recentBases(history, { agent, t: Date.now() }, cfg.repeatWindow, visible, true);
  let selected: { text: string; base: (typeof all)[number]; exact: boolean } | undefined;
  const compact = !now.folded && (call.kind === 'mcp' && (call.unwrapped || now.size > 2700) && (call.text?.includes('\n') ?? false) || looksLikeData(now.text) && now.size > 4000);
  const hint = recall(now.id).replace(/ --lines 1-120 \(or --grep TEXT\)$/, '').replace(/ lines=1-120 \(or fl_search\)$/, '');
  if (policy !== "off") {
    // A pointer to a previous delta is safe only if its dependency chain is still visible.
    for (const base of all) {
      if (base.event.src !== now.id || !base.event.rid) continue;
      // The same archive ID does not mean an earlier lossy fold exposed the full result.
      if (!now.folded && base.event.id && base.event.fd !== 'repeat') continue;
      const text = samePointer({ now, base, recall: hint, compact: compact || smallExact });
      if (text !== null) { selected = { text, base, exact: true }; break; }
    }
    if (!selected && !smallExact && !/\bgit (?:diff|show|log|stash)\b/.test(command ?? '') && !/^diff --git /m.test(now.text)) {
      const bases = all.filter((b) => b.event.v || allowDeltas || b.event.n.startsWith('mcp__'));
      const seen = new Set<string>();
      for (const base of bases) {
        const v = base.event.v ?? base.event.rv;
        if (!v || !base.event.rid || seen.has(v)) continue;
        seen.add(v);
        if (seen.size > 12) break;
        const r = { now, base, recall: hint,
          compact: compact || (!now.folded && base.event.n.startsWith('mcp__') && call.kind === 'bash'),
          preserveTimes: call.kind === 'mcp' || base.event.n.startsWith('mcp__') || looksLikeData(now.text),
        };
        let candidate: string | null = null;
        if (now.folded && base.event.id && base.event.v) {
          const full = [base.event.src!, now.id].map((id) => store.getArchive(id));
          if (full.every((x) => x !== null && x.length <= MAX_DIFF_BYTES)) candidate = listChanges(r, comparable(full[0]!), comparable(full[1]!));
        }
        const before = candidate === null ? store.getView(v) : null;
        if (before !== null) candidate = listChanges(r, before, now.text, now.folded);
        if (candidate !== null && (!selected || byteLen(candidate) < byteLen(selected.text))) selected = { text: candidate, base, exact: false };
      }
    }
    if (selected && policy === "grace") {
      // A different result is not a repeat; only consume grace when we would shorten.
      store.appendGuard({ e: 'pass', t: Date.now(), id: now.id, s: key });
    } else if (selected) {
      if (!now.folded) store.putArchive(call.text!, { folder: 'repeat', s: signature });
      // An identical pointer does not introduce a new dependency. Keep referring to
      // the underlying full view or actual delta, never a chain of identical pointers.
      const reliable = !selected.exact && !now.folded && (!selected.base.event.id || selected.base.event.fd === 'repeat') && !/only times differ/.test(selected.text);
      const reconstructed = reliable ? store.putView(now.text) : undefined;
      store.appendGuard({ e: 'fold', t: Date.now(), id: now.id, s: key });
      // Track the actual base so a future pointer cannot outlive its dependency.
      return { src: now.id, ...(reconstructed ? { reconstructed, parent: selected.base.event.rid! } : {}), rid: randomUUID(), shown: { id: now.id, text: selected.text } };
    }
  }
  return { src: now.id, view: store.putView(now.text), rid: randomUUID() };
}

function onToolResult(input: HookInput, call: ToolCall, cfg: Config, store: Store, projectDir: string): string {
  // Redact before deriving anything: signatures mask digits, which would hide a key from the redactor.
  const command = call.command === undefined ? undefined : redact(call.command);
  const own = command === undefined ? undefined : OWN_COMMAND.exec(command)?.[1];
  // A batch exits 0 with failures inside: judge it, and count it, by the step its header names.
  // Only if the batch is the first program: otherwise its header could be another program's output.
  const batch = !call.failed && call.text !== null && command !== undefined && BATCH_COMMAND.test(commandSignature(command)) ? parseBatchHeader(call.text) : null;
  const signature = batch?.signature ?? (command !== undefined ? commandSignature(command) : call.filePath ? `${call.name} ${call.filePath}` : call.name);
  const recall = recallHint(projectDir, input.cwd);

  let folded: FoldResult | null = null;
  try {
    folded = fold(call, signature, command, cfg, store, recall);
  } catch (error) {
    // The original output still reaches Claude; only the saving is lost.
    store.logError('fold', error);
  }
  const history = store.events(input.sessionId);
  let again: Repeat = {};
  try {
    if (!batch) again = repeat(input, call, signature, command, own, folded, history, cfg, store, recall);
  } catch (error) {
    store.logError('repeat', error);
  }
  const shown = again.shown ? { ...again.shown, bytes: byteLen(again.shown.text), folder: 'repeat' } : folded;
  // Out of its JSON wrapper the same text is shorter, with nothing left out.
  let plain: string | undefined;
  if (!shown && call.unwrapped && call.replaceable && !call.persisted && call.text !== null && call.nativeBytes - byteLen(call.text) >= UNWRAP_MIN_SAVED) {
    try {
      store.putArchive(call.text, { folder: 'unwrapped', s: signature });
      plain = call.text;
    } catch (error) {
      store.logError('unwrap', error);
    }
  }

  if (!shown && call.kind === 'mcp' && call.unwrapped && call.replaceable && !call.persisted && call.text !== null && redact(call.text) === call.text) {
    const compact = compactJsonIndent(call.text);
    if (byteLen(call.text) - byteLen(compact) >= 512) {
      try {
        store.putArchive(call.text, { folder: 'unwrapped', s: signature });
        plain = compact;
      } catch (error) {
        store.logError('compact-json', error);
      }
    }
  }
  const text = call.text ?? '';
  // Reports about failures (ledger, xray, …) are not failures.
  const isView = command !== undefined && (VIEW_COMMAND.test(signature) || (own !== undefined && own !== 'exec'));
  const failed = call.failed || batch?.failed === true || ((call.kind === 'bash' || call.kind === 'own') && !isView && looksFailed(text)) || (call.kind === 'mcp' && MCP_ERROR.test(text));
  const file = call.filePath ?? (isView && !failed && own === undefined ? signature : undefined);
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
    out: shown?.bytes ?? (plain === undefined ? call.nativeBytes : byteLen(plain)),
    ...(failed && !call.interrupted ? { h: batch?.hash ?? errorHash(redact(text), signature) } : {}),
    ...(file && text !== '' && !call.editKey ? { c: shortHash(text) } : {}),
    ...(call.editKey ? { eh: shortHash(call.editKey) } : {}),
    ...(file ? { f: file } : {}),
    ...(shown ? { id: shown.id, fd: shown.folder } : {}),
    ...(input.agentId ? { ag: shortHash(input.agentId) } : {}),
    ...(again.view ? { v: again.view } : {}),
    ...(again.rid ? { rid: again.rid } : {}),
    ...(again.parent ? { parent: again.parent } : {}),
    ...(again.reconstructed ? { rv: again.reconstructed } : {}),
    ...(again.src ? { src: again.src, ...(input.toolUseId ? { u: input.toolUseId.slice(0, 64) } : {}) } : {}),
    ...(again.shown ? { rp: 1 as const } : {}),
    ...(ec ? { ec } : {}),
    ...(ctx !== undefined ? { ctx } : {}),
  };
  store.appendEvent(input.sessionId, event);

  const events: SessionEvent[] = [...history, event];
  let dead: ReturnType<typeof recordFailure>;
  try {
    if (!event.ok) dead = recordFailure(store, input.sessionId, events, cfg);
    else if (own === undefined || own === 'exec') markFixed(store, signature);
  } catch (error) {
    store.logError('ledger', error);
  }
  const quota = store.alertCount(input.sessionId) < cfg.maxAlertsPerSession;
  let advice = (quota ? evaluate(events, cfg, dead) : null) as { key: string; kind: string; text: string } | null;
  // In a worktree of its own the session's MCP servers still run in the main checkout: fl_exec would test the wrong files.
  const sameTree = runningAsDropIn(projectDir) || input.cwd === undefined || (inside(projectDir, real(input.cwd)) && !real(input.cwd).replaceAll('\\', '/').includes('/.claude/worktrees/'));
  if (quota && !advice && sameTree && call.failed && command && /\[\d+ characters truncated\]/.test(text) && !events.some((e) => e.e === 'alert' && e.kind === 'hint')) {
    const how = runningAsDropIn(projectDir) ? `\`node ${DROPIN_FILE} exec -- <command>\`` : 'the fl_exec tool';
    advice = { key: 'hint:truncated', kind: 'hint', text: `FoldLens: Claude Code cut the middle out of this failed output. Running it through ${how} returns every failure with the noise folded.` };
  }
  if (advice) store.appendEvent(input.sessionId, { e: 'alert', t: Date.now(), k: advice.key, kind: advice.kind, bytes: byteLen(advice.text) });
  return renderHookOutput(input.event, { updated: shown ? call.rebuild(shown.text) : plain === undefined ? undefined : call.rebuild(plain), context: advice?.text });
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
        // Only where the handoff file is in use already: hooks do not add files to a project.
        if (hasState(projectDir)) {
          try {
            handoff(projectDir, store, {}, { transcriptPath: input.transcriptPath, sessionId: input.sessionId, recall: stateRecall(projectDir) });
          } catch (error) {
            store.logError('handoff', error);
          }
        }
        store.writeCheckpoint(input.sessionId, checkpointFor(store, input.sessionId, input.transcriptPath, `read with ${recallHint(projectDir, input.cwd)('ID')}`));
        return '';
      case 'SessionStart': {
        if (input.source !== 'compact') {
          if (config.retentionDays > 0) store.prune(config.retentionDays);
          store.pruneViews();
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
