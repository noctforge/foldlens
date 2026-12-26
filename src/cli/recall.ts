/** Shared by the MCP tools and the CLI, so both modes behave the same. */
import { clip } from '../folders/shared.ts';
import { byteLen, excerpt, fmtBytes } from '../core/text.ts';
import { isArchiveId } from '../store/paths.ts';
import { search } from '../store/search.ts';
import type { Store } from '../store/store.ts';

const MAX_BYTES = 12_000;

export function parseRange(spec: string | undefined, total: number): [number, number] {
  if (!spec) return [1, Math.min(120, total)];
  const m = /^(\d{1,9})(?:-(\d{1,9}))?$/.exec(spec.trim());
  if (!m) throw new Error('lines must look like 40 or 40-120');
  const from = Math.max(1, Number(m[1]));
  const to = Math.min(total, m[2] === undefined ? from : Number(m[2]));
  if (from > to) throw new Error(`line range is empty: the archive has ${total} lines`);
  return [from, to];
}

export function readArchive(store: Store, id: string, opts: { lines?: string | undefined; grep?: string | undefined }): string {
  if (!isArchiveId(id)) throw new Error('invalid archive id: expected fl_ followed by 12 hex characters');
  const text = store.getArchive(id);
  if (text === null) throw new Error(`${id} is not in this project's archive (purged, or from another machine)`);
  store.recordExpand(id);
  const all = text.split(/\r?\n/);
  const out: string[] = [];
  let bytes = 0;
  const push = (line: string): boolean => {
    bytes += byteLen(line) + 1;
    if (bytes > MAX_BYTES) return false;
    out.push(line);
    return true;
  };

  if (opts.grep) {
    // Literal, case-insensitive: no user-supplied regular expressions.
    const needle = opts.grep.toLowerCase();
    const hits = all.flatMap((l, i) => (l.toLowerCase().includes(needle) ? [i] : []));
    let shown = 0;
    for (const i of hits) {
      if (!push(`${i + 1}: ${excerpt(all[i]!, [needle], 3000)}`)) break;
      shown++;
    }
    return `${id}: ${hits.length} of ${all.length} lines contain the text${shown < hits.length ? `, first ${shown} shown` : ''}\n${out.join('\n')}`;
  }

  const [from, to] = parseRange(opts.lines, all.length);
  let last = from - 1;
  for (let i = from; i <= to; i++) {
    let line = all[i - 1]!;
    // A single line can exceed the whole budget (minified JSON): show its start rather than nothing.
    if (i === from && byteLen(line) > MAX_BYTES - 200) line = `${clip(line, 2500)} (one very long line: use grep)`;
    if (!push(line)) break;
    last = i;
  }
  const more = last < all.length ? ` | next: ${last + 1}-${Math.min(all.length, last + 120)}` : '';
  return `${id} lines ${from}-${last} of ${all.length} (${fmtBytes(byteLen(text))})${more}\n${out.join('\n')}`;
}

export async function searchArchives(store: Store, query: string, opts: { id?: string | undefined; limit?: number | undefined }): Promise<string> {
  if (opts.id !== undefined && !isArchiveId(opts.id)) throw new Error('invalid archive id: expected fl_ followed by 12 hex characters');
  const { hits } = await search(store, query, { ...(opts.id ? { id: opts.id } : {}), ...(opts.limit ? { limit: opts.limit } : {}) });
  if (hits.length === 0) return 'no matches in the archive';
  for (const id of new Set(hits.map((h) => h.id))) store.recordExpand(id);
  return hits.map((h) => `${h.id} lines ${h.from}-${h.to}\n${h.lines.map((l) => `  ${l}`).join('\n')}`).join('\n');
}
