import { isErrorLine } from '../core/text.ts';
import { clip } from './shared.ts';
import type { FoldBody, Folder, FoldInput } from './types.ts';

const HEAD = 30;
const TAIL = 30;
const MAX_ERRORS = 40;

export const generic: Folder = {
  name: 'generic',
  detect: (): boolean => true,

  fold({ lines, text }: FoldInput): FoldBody | null {
    if (lines.length <= HEAD + TAIL + 5) {
      // Few but very long lines (minified output, one-line blobs).
      if (text.length / lines.length < 300) return null;
      const signals = lines.filter(isErrorLine).length;
      return { body: lines.map((l) => (l.length > 900 ? `${l.slice(0, 600)}… [+${l.length - 800} chars] …${l.slice(-200)}` : l)).join('\n'), signals };
    }
    const middle = lines.slice(HEAD, -TAIL);
    const hits = middle.map((l, i) => ({ n: HEAD + i + 1, l })).filter((x) => isErrorLine(x.l));
    const seen = new Map<string, number>();
    const unique = hits.filter((h) => {
      const n = (seen.get(h.l.trim()) ?? 0) + 1;
      seen.set(h.l.trim(), n);
      return n === 1;
    });
    const out = [...lines.slice(0, HEAD).map((l) => clip(l))];
    if (hits.length === 0) out.push(`⋯ ${middle.length} lines, no error-like lines among them`);
    else {
      out.push(`⋯ ${middle.length} lines, ${hits.length} error-like (${unique.length} distinct):`);
      out.push(...unique.slice(0, MAX_ERRORS).map((h) => `L${h.n}: ${clip(h.l)}`));
      if (unique.length > MAX_ERRORS) out.push(`(+${unique.length - MAX_ERRORS} more)`);
      out.push('⋯');
    }
    out.push(...lines.slice(-TAIL).map((l) => clip(l)));
    return { body: out.join('\n'), signals: hits.length };
  },
};
