import { createHash } from 'node:crypto';

export const byteLen = (s: string): number => Buffer.byteLength(s, 'utf8');
export const sha256 = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');
export const shortHash = (s: string): string => sha256(s).slice(0, 12);

/** Deliberately simple and applied equally to "before" and "after": 4 bytes per token. */
export const BYTES_PER_TOKEN = 4;
export const estimateTokens = (bytes: number): number => Math.ceil(bytes / BYTES_PER_TOKEN);

export function fmtBytes(n: number): string {
  if (Math.abs(n) < 1024) return `${Math.round(n)}B`;
  if (Math.abs(n) < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

export function fmtTokens(n: number): string {
  const a = Math.abs(n);
  if (a < 1000) return String(Math.round(n));
  if (a < 1e6) return `${(n / 1000).toFixed(a < 1e4 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}

export const truncate = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`);

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]{0,2048}(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** Removes ANSI codes and keeps only the final state of carriage-return progress lines. */
export function cleanTerminal(text: string): string {
  let out = text.includes('\x1b') ? text.replace(ANSI, '') : text;
  if (!out.includes('\r')) return out;
  out = out.replace(/\r+\n/g, '\n');
  if (!out.includes('\r')) return out;
  return out
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const parts = line.split('\r').filter((p) => p.trim() !== '');
      // An error overwritten by a later progress frame must survive.
      const errors = parts.slice(0, -1).filter(isErrorLine);
      return [...errors, parts.at(-1) ?? ''].join('\n');
    })
    .join('\n');
}

const ERROR_WORDS =
  /\b(?:errors?|fatal|exceptions?|traceback|panic(?:ked)?|failed|failures?|failing|segfault|segmentation fault|undefined reference|cannot|could not|unable to|not found|denied|refused|timed? ?out|assert(?:ion)?|abort(?:ed)?|killed|core dumped|out of memory|critical|not recognized)\b|\bERR!|[a-z](?:Error|Exception)\b|^E\s{2,}|\bERR_[A-Z_]+|\bEXCEPTION_[A-Z_]+/i;
const NOT_ERRORS =
  /\b(?:0|no|zero|without) (?:errors?|failures?|failed|failing)\b|\b(?:errors?|failed|failures?):? ?=?0\b|\berrors?[-_.]?(?:handler|boundary|page|log|code)s?\b/gi;

export function isErrorLine(line: string): boolean {
  const s = line.length > 2000 ? line.slice(0, 2000) : line;
  if (!ERROR_WORDS.test(s)) return false;
  return ERROR_WORDS.test(s.replace(NOT_ERRORS, ''));
}
export const isWarningLine = (line: string): boolean => /\bwarn(?:ing)?s?\b/i.test(line.slice(0, 2000)) && !/\b0 warnings?\b/i.test(line);

/** Collapses the variable parts of a line so that repeated messages share one key. */
export function template(line: string): string {
  return line
    .slice(0, 600)
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{8,64}\b/gi, '<hex>')
    .replace(/\d+(?:[.,:]\d+)*/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Strips only volatile parts. Plain counts stay, so "5 failed" and "3 failed" remain different. */
function stabilise(line: string): string {
  return line
    .slice(0, 400)
    .replace(/\d{4}-\d\d-\d\d[T ]?(?:\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?)?Z?/g, '<ts>')
    .replace(/\b\d{1,2}:\d\d(?::\d\d)?(?:[.,]\d+)?\b/g, '<ts>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/gi, '<hex>')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds?|m|min|MB|KB|GB|MiB|KiB|M|K|G)\b/g, '<dur>')
    .replace(/\/(?:tmp|var\/folders)\/[^\s:'")]+/g, '<tmp>')
    .replace(/\b[a-z]:[\\/][^:'"<>|]{0,200}?[\\/]te?mp[\\/][^\s:'")]+/gi, '<tmp>')
    .replace(/:\d+(?::\d+)?\b/g, ':<pos>')
    .replace(/\b(pid|process|thread)[ =:]*\d+/gi, '$1 <n>')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Same root cause gives the same hash across timestamps, durations and addresses. */
export function errorHash(text: string, fallbackKey = ''): string {
  const lines = cleanTerminal(text)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !/^Exit code \d+$/.test(l));
  let picked = lines.filter(isErrorLine);
  picked = picked.length > 8 ? [...picked.slice(0, 5), ...picked.slice(-3)] : picked;
  if (picked.length === 0) picked = lines.slice(-3);
  const body = picked.map(stabilise).join('\n');
  // Too little text to identify a cause: only treat it as "the same" for the same command.
  return shortHash(body.length >= 20 ? body : `${fallbackKey}\n${body}`);
}

/** Commands such as `npm test | tail` exit 0 even though the run failed. */
export function looksFailed(text: string): boolean {
  const t = text.length > 60_000 ? `${text.slice(0, 20_000)}\n${text.slice(-40_000)}` : text;
  return (
    /(?:^|[\s=:,(])[1-9]\d* (?:failed|failing|failures?|errors?)\b(?!\s*:?\s*0)/im.test(t) ||
    /^(?:npm ERR!|npm error|Traceback \(most recent|panic:|fatal:|error(?:\[[A-Z]?\d+\])?:|FAILED\b|FAIL\b|make(?:\[\d+\])?: \*\*\*|\[exit [1-9])/m.test(t) ||
    /\berror TS\d+:/.test(t)
  );
}

/** Control characters out, whitespace collapsed, length capped: safe to quote inside an advisory. */
export function sanitizeInline(s: string, max = 100): string {
  return truncate(s.replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069<>`]+/g, ' ').replace(/\s+/g, ' ').trim(), max);
}

/** On Windows Claude Code runs commands with its PowerShell tool by default, elsewhere with Bash. */
export const SHELL_TOOL = /^(?:Bash|PowerShell)$/;

const OWN_EXEC = /^.*?foldlens(?:\.mjs)?["']?\s+exec\s+(?:--timeout[=\s]\S+\s+)?--\s+/s;

/** Stable key for "the same command": used by the watchdog and the anti-retry guard. */
export function commandSignature(command: string): string {
  let c = command.replace(OWN_EXEC, '').replace(/\s+/g, ' ').trim();
  c = c.replace(/^(?:(?:cd|Set-Location|Push-Location)(?: -(?:Literal)?Path)? (?:"[^"]*"|'[^']*'|\S+?) ?(?:&&|;) ?)+/i, '');
  c = c.replace(/^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*) )+/, '');
  // PowerShell: `$env:CI = '1'; & npm test *>&1 | Select-Object -Last 40` is `npm test` too.
  c = c.replace(/^(?:\$[\w:]+ ?= ?(?:"[^"$]*"|'[^']*'|[\w.$-]+) ?; ?)+/, '').replace(/^& ?(?=\S)/, '');
  c = c.replace(/ ?[2*]>&1/g, '').replace(/(?: ?\| ?(?:(?:tail|head)(?: -n)? ?-?\d*|(?:Select-Object|select) -(?:Last|First) \d+|Out-String(?: -Width \d+)?))+$/i, '').trim();
  const masked = c.replace(/\d+/g, '#');
  return masked.length <= 120 ? masked : `${masked.slice(0, 107)}~${shortHash(masked)}`;
}

const SOURCE_EXT =
  /\.(?:[cm]?[jt]sx?|py|pyi|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|php|lua|sh|bash|zsh|fish|sql|css|scss|less|html?|vue|svelte|astro|md|mdx|rst|toml|ya?ml|ini|cfg|conf|glsl|vert|frag|wgsl|hlsl|proto|graphql|tf|dockerfile|gd|ex|exs|hs|ml|scala|dart|r|jl)$/i;
export const isSourceFile = (path: string): boolean => SOURCE_EXT.test(path) || /(?:^|[\\/])(?:Dockerfile|Makefile|CMakeLists\.txt)$/i.test(path);

const lastStage = (command: string): string =>
  (command.split(/&&|;|\n/).filter((p) => p.trim() !== '').at(-1) ?? '').split(/\|(?!\|)/).at(-1)!.trim();

/** The agent deliberately picked these lines, so a generic head/tail fold would hide the answer. */
export function isTargetedSelection(command: string): boolean {
  const stage = lastStage(command);
  return (
    /^(?:sudo )?(?:grep|egrep|rg|ag|ack|head|tail|sed|awk|cut|jq|yq|wc|git (?:grep|blame|show [^|]*:))\b/.test(stage) ||
    /^(?:Select-String|sls|findstr|Select-Object|select|Where-Object|where|\?|Measure-Object|(?:Get-Content|gc)\b.* -(?:Tail|TotalCount|Head|First|Last))(?:\s|$)/i.test(stage)
  );
}

/** `cat src/app.ts` and friends: source code is never folded. */
export function isSourceView(command: string): boolean {
  const stage = command.split(/&&|;|\n/).filter((p) => p.trim() !== '').at(-1)?.split(/\|(?!\|)/)[0]?.trim() ?? '';
  const call = /^\$?\(*\s*\[(?:System\.)?IO\.File\]::ReadAll(?:Text|Lines)\(/i.exec(stage)?.[0];
  if (!call && !/^(?:sudo )?(?:cat|bat|batcat|nl|less|more|head|tail|sed|awk|git show)\b/.test(stage) && !/^\(*(?:\$\w+ ?= ?)?\(*(?:Get-Content|gc|type|cat)\s/i.test(stage)) return false;
  const args = call ? [stage.slice(call.length)] : stage.split(/\s+/).slice(1);
  // `(Get-Content "a.ts")[0..40]`: what follows the closing quote or bracket is not part of the name.
  return args.some((a) => a.split(',').some((x) => isSourceFile(x.replace(/^["'(]+/, '').replace(/["')].*$/, ''))));
}

/** The same for any part of a compound command, also behind `foldlens exec --`. */
export const showsSource = (command: string): boolean => command.replace(OWN_EXEC, '').split(/&&|\|\||[;|\n]/).some(isSourceView);

/** Short lines as they are; long ones as windows around each match, so minified text stays searchable. */
export function excerpt(line: string, needles: string[], max = 600): string {
  if (line.length <= max) return line;
  const low = line.toLowerCase();
  const windows: string[] = [];
  const radius = 140;
  let from = 0;
  while (windows.length < Math.floor(max / 150)) {
    const at = needles.map((x) => low.indexOf(x, from)).filter((i) => i >= 0).sort((a, b) => a - b)[0];
    if (at === undefined) break;
    windows.push(`@${at} …${line.slice(Math.max(0, at - radius), at + radius)}…`);
    from = at + radius;
  }
  return windows.length ? windows.join(' ') : truncate(line, max);
}
