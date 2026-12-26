import type { Config } from '../core/config.ts';
import type { GuardEvent } from '../store/store.ts';

export type GuardLevel = 'normal' | 'relaxed' | 'off';

/**
 * Anti-retry guard. If the agent keeps pulling folded text back for a signature, folding it costs
 * extra turns, so back off: first a 4x higher threshold, then no folding at all.
 */
export function guardLevel(events: GuardEvent[], signature: string, cfg: Config): { level: GuardLevel; rate: number; folds: number } {
  const mine = events.filter((e) => e.s === signature);
  const folds = mine.filter((e) => e.e === 'fold').slice(-20);
  const expanded = new Set(mine.filter((e) => e.e === 'expand').map((e) => e.id));
  const hits = folds.filter((f) => expanded.has(f.id)).length;
  const rate = folds.length === 0 ? 0 : hits / folds.length;
  let level: GuardLevel = 'normal';
  if (folds.length >= cfg.expandMinFolds && rate > cfg.expandRateLimit) level = rate > 0.6 ? 'off' : 'relaxed';
  return { level, rate, folds: folds.length };
}
