import type { Config } from '../core/config.ts';
import { fmtBytes, fmtTokens, sanitizeInline } from '../core/text.ts';
import { describeAttempts } from '../ledger/index.ts';
import type { DeadEnd, SessionEvent, ToolEvent } from '../store/store.ts';

export interface Advice {
  key: string;
  kind: 'repeat-failure' | 'repeat-edit' | 'repeat-read' | 'context-bloat';
  text: string;
}

/** At least this many tool calls between any two advisories, whatever their cause. */
const GLOBAL_GAP = 5;
const isTool = (e: SessionEvent): e is ToolEvent => e.e === 'tool';

/**
 * Pure function over the session journal, whose last tool event is the current call.
 * The per-session cap is enforced by the caller, which can see beyond the journal tail.
 * Advice is phrased as facts with one suggestion, never blocks, and never quotes tool output:
 * that text is untrusted and must not be promoted into a system reminder.
 * `dead` is the ledger entry of the current failure. One that was known before this call, perhaps
 * from an earlier session, is worth saying at once instead of at the third repeat.
 */
export function evaluate(events: SessionEvent[], cfg: Config, dead?: { entry: DeadEnd; known: boolean }): Advice | null {
  const lastIdx = events.findLastIndex(isTool);
  if (lastIdx < 0) return null;
  const current = events[lastIdx] as ToolEvent;

  const callsSince = (i: number): number => events.slice(i + 1).filter(isTool).length;
  const lastAlert = events.findLastIndex((e) => e.e === 'alert' && e.kind !== 'hint');
  if (lastAlert >= 0 && callsSince(lastAlert) < GLOBAL_GAP) return null;
  const cooling = (key: string): boolean => {
    const i = events.findLastIndex((e) => e.e === 'alert' && e.k === key);
    return i >= 0 && callsSince(i) < cfg.alertCooldown;
  };

  const tools = events.filter(isTool);
  const recent = tools.slice(-cfg.loopWindow);
  const sinceCompact = events.slice(events.findLastIndex((e) => e.e === 'compact') + 1).filter(isTool);

  if (!current.ok && current.h) {
    const same = recent.filter((e) => !e.ok && e.h === current.h);
    const key = `fail:${current.h}`;
    if (dead?.known && !cooling(key)) {
      return {
        key,
        kind: 'repeat-failure',
        text:
          `FoldLens: this is a recorded dead end. \`${sanitizeInline(current.s, 90)}\` has now failed this way ${describeAttempts(dead.entry)}${/[.!?]$/.test(dead.entry.shortNote) ? '' : '.'} ` +
          'Do not derive it again: take another approach, or change the cause first and then re-run once.',
      };
    }
    if (same.length >= cfg.loopThreshold && !cooling(key)) {
      const edited = recent.slice(recent.indexOf(same[0]!)).some((e) => e.eh !== undefined && e.ok);
      const commands = new Set(same.map((e) => e.s)).size;
      return {
        key,
        kind: 'repeat-failure',
        text:
          `FoldLens: the same error has come back ${same.length} times in the last ${recent.length} tool calls ` +
          `(${commands > 1 ? `${commands} different commands, latest ` : ''}\`${sanitizeInline(current.s, 90)}\`${current.ec ? `, ${sanitizeInline(current.ec, 40)}` : ''}). ` +
          (edited
            ? 'The edits made in between did not change it, so the cause is probably elsewhere: re-read the first error and test that assumption directly.'
            : 'Nothing was edited in between, so another run will most likely fail the same way: inspect the cause or switch approach.') +
          ' If it is blocked by the environment, note that and move on to other work.',
      };
    }
  }

  if (current.eh) {
    const same = recent.filter((e) => e.eh === current.eh);
    const key = `edit:${current.eh}`;
    if (same.length >= cfg.loopThreshold && !cooling(key)) {
      return {
        key,
        kind: 'repeat-edit',
        text: `FoldLens: an identical edit to ${sanitizeInline(current.f ?? 'the same file', 90)} has been attempted ${same.length} times. Something is reverting it or it is not matching: check the file's current content and any formatter or generator that rewrites it.`,
      };
    }
  }

  // A repeat that was shortened has said so already.
  if (current.f && current.c && !current.eh && !current.rp && current.nat >= 2048) {
    const same = sinceCompact.filter((e) => e.ag === current.ag && e.f === current.f && e.c === current.c && !e.eh);
    const key = `read:${current.f}`;
    if (same.length >= cfg.loopThreshold && !cooling(key)) {
      const id = same.findLast((e) => e.id)?.id;
      return {
        key,
        kind: 'repeat-read',
        text:
          `FoldLens: ${sanitizeInline(current.f, 90)} (${fmtBytes(current.nat)}) has been read ${same.length} times without changing. Its content is already in context` +
          (id ? `; for a specific part, read lines from archive ${id}.` : '; for a specific part, read only a line range.'),
      };
    }
  }

  const ctx = current.ctx;
  if (ctx !== undefined && ctx >= cfg.contextAlertTokens) {
    const key = `ctx:${Math.floor(ctx / (cfg.contextAlertTokens / 2))}`;
    if (!cooling(key) && !events.some((e) => e.e === 'alert' && e.k === key)) {
      const samples = sinceCompact.filter((e) => e.ctx !== undefined);
      const first = samples[0];
      const span = first ? sinceCompact.length - 1 - sinceCompact.indexOf(first) : 0;
      const slope = first && span >= 10 ? ` and grows by about ${fmtTokens((ctx - first.ctx!) / span)} per tool call` : '';
      return {
        key,
        kind: 'context-bloat',
        text: `FoldLens: context is now about ${fmtTokens(ctx)} tokens${slope}; every further turn re-reads all of it. At the next natural break, record goal, decisions and open items in a checkpoint or a notes file so a compaction loses nothing, and prefer narrow reads.`,
      };
    }
  }
  return null;
}
