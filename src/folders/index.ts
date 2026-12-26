import type { Config } from '../core/config.ts';
import { BASH_INLINE_LIMIT } from '../core/native.ts';
import { toLf } from '../core/platform.ts';
import { redact } from '../core/redact.ts';
import { byteLen, cleanTerminal, fmtBytes, isSourceView, isTargetedSelection } from '../core/text.ts';
import type { Store } from '../store/store.ts';
import { archiveId } from '../store/paths.ts';
import { buildLog } from './build-log.ts';
import { generic } from './generic.ts';
import { geometry } from './geometry.ts';
import { gitDiff } from './git-diff.ts';
import { guardLevel } from './guard.ts';
import { json } from './json.ts';
import { serverLog } from './server-log.ts';
import { testRunner } from './test-runner.ts';
import type { FoldBody, Folder, FolderName, FoldInput } from './types.ts';

export const FOLDERS: Folder[] = [geometry, gitDiff, testRunner, serverLog, json, buildLog, generic];
export const FOLD_MARK = '[FoldLens ';

/** Fold of an output that Claude Code would have replaced by a 2KB preview may use up to this much. */
const PERSISTED_MAX_BYTES = 6144;

export interface FoldRequest {
  text: string;
  signature: string;
  command?: string | undefined;
  filePath?: string | undefined;
  /** Bytes Claude Code would put in context without FoldLens. */
  nativeBytes: number;
  /** Claude Code spilled this output to disk and would show only a preview. */
  persisted?: boolean;
  /** Minimum size for this source, if higher than the configured threshold. */
  minBytes?: number;
  /** Restrict which folders may be used. */
  allow?: FolderName[];
  /** How the agent gets the full text back, for a given id. */
  recall: (id: string) => string;
}

export interface FoldResult {
  id: string;
  folder: FolderName;
  text: string;
  bytes: number;
  signals: number;
}

export function pickFold(input: FoldInput, allow?: FolderName[]): (FoldBody & { folder: FolderName }) | null {
  for (const folder of FOLDERS) {
    if (allow && !allow.includes(folder.name)) continue;
    if (!folder.detect(input)) continue;
    const result = folder.fold(input);
    if (result) return { ...result, folder: folder.name };
  }
  return null;
}

/** Pure decision: returns the folded text, or null when the output must pass through untouched. */
export function planFold(req: FoldRequest, cfg: Config): (FoldResult & { source: string }) | null {
  const rawBytes = byteLen(req.text);
  if (rawBytes < Math.max(cfg.thresholdBytes, req.minBytes ?? 0) || rawBytes > cfg.maxInputBytes) return null;
  if (req.text.startsWith(FOLD_MARK)) return null;

  const source = redact(req.text);
  const text = cleanTerminal(source);
  const lines = text.split('\n');
  const input: FoldInput = { text, lines, command: req.command, filePath: req.filePath };
  const command = req.command ?? '';

  let allow = req.allow;
  if (isSourceView(command)) allow = ['geometry-asset'];
  else if (isTargetedSelection(command)) allow = (allow ?? FOLDERS.map((f) => f.name)).filter((n) => n !== 'generic' && n !== 'build-log');

  const fold = pickFold(input, allow);
  if (!fold) return null;
  const id = archiveId(source);
  const folded = `${FOLD_MARK}${id}] ${fold.folder}: ${fmtBytes(rawBytes)}, ${lines.length} lines, folded once. Full text: ${req.recall(id)}\n${fold.body}`;
  const bytes = byteLen(folded);

  if (req.persisted) {
    // The native preview is already small. Replace it only when that costs nothing or shows a problem.
    const cheaper = bytes <= req.nativeBytes;
    if (!cheaper && !(fold.signals > 0 && bytes <= PERSISTED_MAX_BYTES)) return null;
  } else if (bytes > req.nativeBytes * cfg.maxFoldRatio) return null;
  return { id, folder: fold.folder, text: folded, bytes, signals: fold.signals, source };
}

/** Guard, fold, archive. Nothing is folded unless the full text is safely on disk first. */
export function foldAndArchive(req: FoldRequest, cfg: Config, store: Store): FoldResult | null {
  if (byteLen(req.text) < cfg.thresholdBytes) return null;
  const { level } = guardLevel(store.guardEvents(), req.signature, cfg);
  if (level === 'off') return null;
  const minBytes = Math.max(req.minBytes ?? 0, level === 'relaxed' ? cfg.thresholdBytes * 4 : 0);
  const plan = planFold({ ...req, minBytes }, cfg);
  if (!plan) return null;
  const id = store.putArchive(plan.source, { folder: plan.folder, s: req.signature });
  store.appendGuard({ e: 'fold', t: Date.now(), id, s: req.signature });
  const { source: _source, ...result } = plan;
  return result;
}

/** fl_exec and `foldlens exec` must return something bounded even when no fold pays off. */
export function foldOrBound(req: FoldRequest, cfg: Config, store: Store): { text: string; fold: FoldResult | null } {
  const fold = foldAndArchive(req, cfg, store);
  if (fold) return { text: fold.text, fold };
  if (byteLen(req.text) <= BASH_INLINE_LIMIT) return { text: toLf(req.text), fold: null };
  const id = store.putArchive(req.text, { folder: 'generic', s: req.signature });
  const text = cleanTerminal(redact(req.text));
  const half = 6000;
  return { text: `${FOLD_MARK}${id}] head and tail of ${fmtBytes(byteLen(req.text))}. Full text: ${req.recall(id)}\n${text.slice(0, half)}\n⋯\n${text.slice(-half)}`, fold: null };
}
