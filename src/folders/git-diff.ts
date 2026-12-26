import { clip } from './shared.ts';
import type { FoldBody, Folder, FoldInput } from './types.ts';

const GENERATED = /(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum|composer\.lock|\.min\.(?:js|css)|\.map|\.snap|\.svg|\.obj|\.gltf|(?:^|\/)(?:dist|build|vendor|generated)\/.*)$/;
const LINES_PER_FILE = 24;
const TOTAL_LINES = 160;

interface FileDiff {
  path: string;
  meta: string[];
  hunks: { header: string; lines: string[] }[];
  add: number;
  del: number;
}

export const gitDiff: Folder = {
  name: 'git-diff',
  detect: ({ lines }: FoldInput): boolean => lines.slice(0, 80).some((l) => l.startsWith('diff --git ')),

  fold({ lines }: FoldInput): FoldBody | null {
    const preamble: string[] = [];
    const files: FileDiff[] = [];
    for (const line of lines) {
      if (line.startsWith('diff --git ')) {
        files.push({ path: / b\/(.+)$/.exec(line)?.[1] ?? line.slice(11), meta: [], hunks: [], add: 0, del: 0 });
        continue;
      }
      const f = files.at(-1);
      if (!f) {
        preamble.push(line);
        continue;
      }
      if (line.startsWith('@@')) f.hunks.push({ header: line, lines: [] });
      else if (f.hunks.length === 0) {
        if (/^(?:new file|deleted file|rename|similarity|Binary|old mode|new mode)/.test(line)) f.meta.push(line);
      } else {
        f.hunks.at(-1)!.lines.push(line);
        if (line.startsWith('+')) f.add++;
        else if (line.startsWith('-')) f.del++;
      }
    }
    const add = files.reduce((a, f) => a + f.add, 0);
    const del = files.reduce((a, f) => a + f.del, 0);
    const out = [...preamble.filter((l) => l.trim() !== '').slice(0, 20).map((l) => clip(l)), `${files.length} files changed, +${add} -${del}`];
    const listed = files.slice(0, 80);
    out.push(...listed.map((f) => `  ${f.path} +${f.add} -${f.del} (${f.hunks.length} hunks)${f.meta.length ? ` [${f.meta.map((m) => clip(m, 60)).join('; ')}]` : ''}`));
    if (files.length > listed.length) out.push(`  +${files.length - listed.length} more files`);

    let budget = TOTAL_LINES;
    let conflicts = 0;
    for (const f of files) {
      if (GENERATED.test(f.path) || f.hunks.length === 0) continue;
      if (budget <= 0) break;
      out.push(`--- ${f.path}`);
      // Carriage returns are gone by now, so both sides would print the same and look like a mistake.
      const side = (sign: string): string => f.hunks.map((h) => h.lines.filter((l) => l.startsWith(sign)).map((l) => l.slice(1)).join('\n')).join('\n@@\n');
      if (f.add > 0 && f.add === f.del && side('+') === side('-')) {
        out.push('only line endings changed');
        continue;
      }
      let left = Math.min(LINES_PER_FILE, budget);
      for (const h of f.hunks) {
        out.push(clip(h.header, 160));
        const changed = h.lines.filter((l) => /^[+-]/.test(l));
        conflicts += changed.filter((l) => /^\+(?:<<<<<<<|>>>>>>>)/.test(l)).length;
        const show = changed.slice(0, Math.max(0, left));
        out.push(...show.map((l) => clip(l, 200)));
        if (changed.length > show.length) out.push(`⋯ ${changed.length - show.length} changed lines`);
        left -= show.length;
        budget -= show.length + 1;
      }
    }
    if (conflicts) out.push(`WARNING: ${conflicts} conflict markers added`);
    return { body: out.join('\n'), signals: conflicts };
  },
};
