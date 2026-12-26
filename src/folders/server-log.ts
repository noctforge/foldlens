import { template } from '../core/text.ts';
import { clip, sample, share } from './shared.ts';
import type { FoldBody, Folder, FoldInput } from './types.ts';

const TIMESTAMP = /^\s*[[(]?(?:\d{4}-\d\d-\d\d[T ]\d\d:\d\d|\d\d\/\w{3}\/\d{4}:|\w{3}\s+\d{1,2} \d\d:\d\d:\d\d|\d\d:\d\d:\d\d)/;
const ACCESS = /"(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) [^"]*" (\d{3})\b/;
const BAD = /\b(?:ERROR|FATAL|CRITICAL|CRIT|EMERG|ALERT|PANIC|SEVERE)\b|\bpanic:|\b(?:error|err|crit|emerg)\]|Traceback|Exception\b/;
const WARN = /\b(?:WARN|WARNING)\b|\bwarn\]/;

type Severity = 'error' | 'warn' | 'info';

function jsonLog(line: string): { severity: Severity; key: string } | null {
  if (!line.startsWith('{')) return null;
  try {
    const o = JSON.parse(line) as Record<string, unknown>;
    const level = o['level'] ?? o['severity'] ?? o['lvl'] ?? o['levelname'];
    const msg = o['msg'] ?? o['message'] ?? o['event'];
    if (level === undefined || msg === undefined) return null;
    const l = String(level).toLowerCase();
    const n = Number(level); // pino and bunyan use numeric levels
    const status = Number(o['status'] ?? o['statusCode'] ?? 0);
    const severity: Severity = /^(?:err|fatal|crit|emerg|panic|alert|severe)/.test(l) || n >= 50 || status >= 500 ? 'error' : l.startsWith('warn') || n === 40 ? 'warn' : 'info';
    return { severity, key: `${l} ${template(String(msg))}` };
  } catch {
    return null;
  }
}

function classify(line: string): { severity: Severity; key: string } {
  const json = jsonLog(line);
  if (json) return json;
  const status = Number(ACCESS.exec(line)?.[1] ?? 0);
  const severity: Severity = BAD.test(line) || status >= 500 ? 'error' : WARN.test(line) ? 'warn' : 'info';
  return { severity, key: `${status || ''}${template(line)}` };
}

export const serverLog: Folder = {
  name: 'server-log',
  detect({ lines }: FoldInput): boolean {
    const s = sample(lines);
    if (s.length < 10) return false;
    return share(s, TIMESTAMP) > 0.5 || share(s, ACCESS) > 0.5 || s.filter((l) => jsonLog(l) !== null).length / s.length > 0.6;
  },

  fold({ lines }: FoldInput): FoldBody | null {
    interface Group {
      severity: Severity;
      count: number;
      lines: { n: number; text: string }[];
    }
    const groups = new Map<string, Group>();
    const statuses = new Map<string, number>();
    let last: Group | undefined;
    let total = 0;
    lines.forEach((line, i) => {
      if (line.trim() === '') return;
      total++;
      const status = ACCESS.exec(line)?.[1];
      if (status) statuses.set(`${status[0]}xx`, (statuses.get(`${status[0]}xx`) ?? 0) + 1);
      // Continuation lines (stack traces) belong to the anomaly above them.
      if (/^\s/.test(line) && last && last.severity !== 'info') {
        if (last.count === 1 && last.lines.length < 12) last.lines.push({ n: i + 1, text: line });
        return;
      }
      const { severity, key } = classify(line);
      const g: Group = groups.get(key) ?? { severity, count: 0, lines: [] };
      groups.set(key, g);
      g.count++;
      if (g.count <= (severity === 'error' ? 2 : 1)) g.lines.push({ n: i + 1, text: line });
      last = g;
    });

    const all = [...groups.values()];
    const bad = all.filter((g) => g.severity === 'error');
    const warn = all.filter((g) => g.severity === 'warn');
    const info = all.filter((g) => g.severity === 'info').sort((a, b) => b.count - a.count);
    const sum = (gs: Group[]): number => gs.reduce((a, g) => a + g.count, 0);
    const render = (g: Group, max: number): string[] => [...(g.count > g.lines.length ? [`×${g.count}`] : []), ...g.lines.map((l) => `L${l.n}: ${clip(l.text, max)}`)];

    const out = [`${total} log lines, ${groups.size} distinct templates; ${sum(bad)} errors, ${sum(warn)} warnings`];
    if (statuses.size > 0) out.push(`HTTP: ${[...statuses].sort().map(([k, v]) => `${k} ×${v}`).join(', ')}`);
    if (bad.length) out.push('-- errors --', ...bad.flatMap((g) => render(g, 500)));
    if (warn.length) out.push('-- warnings --', ...warn.slice(0, 25).flatMap((g) => render(g, 300)));
    if (warn.length > 25) out.push(`(+${warn.length - 25} more warning templates)`);
    out.push('-- most frequent --', ...info.slice(0, 10).map((g) => `×${g.count} L${g.lines[0]!.n}: ${clip(g.lines[0]!.text, 200)}`));
    const rare = info.slice(10).filter((g) => g.count === 1);
    if (rare.length) out.push('-- one-off --', ...rare.slice(0, 8).map((g) => `L${g.lines[0]!.n}: ${clip(g.lines[0]!.text, 200)}`));
    if (info.length > 10 + Math.min(rare.length, 8)) out.push(`(+${info.length - 10 - Math.min(rare.length, 8)} more info templates)`);
    const tail = lines.findLastIndex((l) => l.trim() !== '');
    out.push(`-- last line --`, `L${tail + 1}: ${clip(lines[tail]!, 300)}`);
    return { body: out.join('\n'), signals: sum(bad) + sum(warn) };
  },
};
