import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeText } from './platform.ts';

export interface Config {
  /** Outputs smaller than this many bytes are never touched. */
  thresholdBytes: number;
  /** A fold is used only if foldedBytes <= nativeBytes * maxFoldRatio. */
  maxFoldRatio: number;
  /** Anything larger is left to Claude Code, to keep hook latency bounded. */
  maxInputBytes: number;
  /** Expand rate above which folding is relaxed for a signature. */
  expandRateLimit: number;
  /** Folds of one signature needed before the expand rate means anything. */
  expandMinFolds: number;
  /** General repeat and approximate-delta threshold. */
  repeatMinBytes: number;
  /** Minimum size for exact-only repeats of unwrapped MCP text. 0 disables the small-result optimization. */
  repeatExactMcpMinBytes: number;
  /** How many tool calls back the earlier result may be. 0 turns the comparison off. */
  repeatWindow: number;
  loopThreshold: number;
  loopWindow: number;
  /** Tool calls before the same advisory may repeat. */
  alertCooldown: number;
  maxAlertsPerSession: number;
  contextAlertTokens: number;
  /** Archives older than this are pruned at session start. 0 keeps everything. */
  retentionDays: number;
  /** Reference rates, USD per million tokens. */
  rateInput: number;
  rateOutput: number;
  rateCacheRead: number;
  rateCacheWrite: number;
}

export const DEFAULTS: Readonly<Config> = Object.freeze({
  thresholdBytes: 4096,
  maxFoldRatio: 0.65,
  maxInputBytes: 8 * 1024 * 1024,
  expandRateLimit: 0.35,
  expandMinFolds: 3,
  repeatMinBytes: 1024,
  repeatExactMcpMinBytes: 512,
  repeatWindow: 60,
  loopThreshold: 3,
  loopWindow: 20,
  alertCooldown: 25,
  maxAlertsPerSession: 12,
  contextAlertTokens: 200_000,
  retentionDays: 30,
  rateInput: 4,
  rateOutput: 20,
  rateCacheRead: 0.2,
  rateCacheWrite: 5,
});

export const CONFIG_FILE = 'foldlens.config.json';

const RANGES: Record<keyof Config, [number, number]> = {
  thresholdBytes: [512, 1e8],
  maxFoldRatio: [0.05, 0.95],
  maxInputBytes: [4096, 64 * 1024 * 1024],
  expandRateLimit: [0, 1],
  expandMinFolds: [1, 1000],
  repeatMinBytes: [1024, 1e8],
  repeatExactMcpMinBytes: [0, 1e8],
  repeatWindow: [0, 200],
  loopThreshold: [2, 100],
  loopWindow: [2, 200],
  alertCooldown: [1, 1e5],
  maxAlertsPerSession: [0, 1000],
  contextAlertTokens: [1000, 1e8],
  retentionDays: [0, 3650],
  rateInput: [0, 1e4],
  rateOutput: [0, 1e4],
  rateCacheRead: [0, 1e4],
  rateCacheWrite: [0, 1e4],
};

/** Only known numeric keys inside safe ranges are honoured: repo config is untrusted input. */
export function loadConfig(projectDir: string): { config: Config; problems: string[] } {
  const config: Config = { ...DEFAULTS };
  const problems: string[] = [];
  let text: string;
  try {
    text = decodeText(readFileSync(join(projectDir, CONFIG_FILE)));
  } catch {
    return { config, problems };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { config, problems: [`${CONFIG_FILE} is not valid JSON; defaults used`] };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { config, problems: [`${CONFIG_FILE} must be a JSON object; defaults used`] };
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (key === '$schema') continue;
    if (!Object.hasOwn(RANGES, key)) {
      problems.push(`unknown key "${key.slice(0, 40)}" ignored`);
      continue;
    }
    const [min, max] = RANGES[key as keyof Config];
    if (typeof value !== 'number' || !(value >= min && value <= max)) {
      problems.push(`"${key}" must be a number in ${min}..${max}; default used`);
      continue;
    }
    config[key as keyof Config] = value;
  }
  return { config, problems };
}
