import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { excerpt } from '../core/text.ts';
import type { Store } from './store.ts';

const CHUNK_LINES = 40;
const SCAN_LIMIT_BYTES = 64 * 1024 * 1024;

export interface Hit {
  id: string;
  /** 1-based inclusive line range of the matching chunk. */
  from: number;
  to: number;
  lines: string[];
}
export interface SearchResult {
  engine: 'fts5' | 'scan';
  hits: Hit[];
}

interface Chunk {
  id: string;
  from: number;
  text: string;
}

function* chunksOf(id: string, text: string): Generator<Chunk> {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += CHUNK_LINES) yield { id, from: i + 1, text: lines.slice(i, i + CHUNK_LINES).join('\n') };
}

export const queryTerms = (q: string): string[] => [...new Set((q.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 12))];

function toHit(chunk: Chunk, terms: string[]): Hit {
  const lines = chunk.text.split('\n');
  const scored = lines
    .map((line, i) => ({ i, line, score: terms.filter((t) => line.toLowerCase().includes(t)).length }))
    .filter((l) => l.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, 4)
    .sort((a, b) => a.i - b.i);
  return {
    id: chunk.id,
    from: chunk.from,
    to: chunk.from + lines.length - 1,
    lines: scored.map((l) => `${chunk.from + l.i}: ${excerpt(l.line, terms, 450)}`),
  };
}

type Sqlite = typeof import('node:sqlite');

/** node:sqlite prints an ExperimentalWarning on import; hold it back for that one import only. */
export async function loadSqlite(): Promise<Sqlite | null> {
  if (process.env['FOLDLENS_NO_SQLITE'] === '1') return null;
  const original = process.emitWarning;
  process.emitWarning = (() => {}) as typeof process.emitWarning;
  try {
    const mod = await import('node:sqlite');
    const db = new mod.DatabaseSync(':memory:');
    db.exec('CREATE VIRTUAL TABLE t USING fts5(x)');
    db.close();
    return mod;
  } catch {
    return null;
  } finally {
    process.emitWarning = original;
  }
}

function searchFts(store: Store, sqlite: Sqlite, terms: string[], id: string | undefined, limit: number): Hit[] {
  const files = store.archiveFiles();
  if (files.length === 0) return [];
  const db = new sqlite.DatabaseSync(join(store.dir, 'index.db'));
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS indexed(id TEXT PRIMARY KEY);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5(id UNINDEXED, start UNINDEXED, body);`);
    const live = new Set(files.map((f) => f.id));
    const isIndexed = db.prepare('SELECT 1 FROM indexed WHERE id = ?');
    const markIndexed = db.prepare('INSERT OR IGNORE INTO indexed(id) VALUES (?)');
    const insert = db.prepare('INSERT INTO chunks(id, start, body) VALUES (?, ?, ?)');
    for (const f of files) {
      if (isIndexed.get(f.id)) continue;
      const text = store.getArchive(f.id);
      if (text === null) continue;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (Number(markIndexed.run(f.id).changes) > 0) for (const c of chunksOf(f.id, text)) insert.run(c.id, c.from, c.text);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    const run = (match: string): Chunk[] => {
      const rows = id
        ? db.prepare('SELECT id, start, body FROM chunks WHERE chunks MATCH ? AND id = ? ORDER BY bm25(chunks) LIMIT ?').all(match, id, limit)
        : db.prepare('SELECT id, start, body FROM chunks WHERE chunks MATCH ? ORDER BY bm25(chunks) LIMIT ?').all(match, limit * 2);
      return rows.map((r) => ({ id: String(r['id']), from: Number(r['start']), text: String(r['body']) }));
    };
    // Every term is quoted, so FTS5 query operators in the input are inert.
    const quoted = terms.map((t) => `"${t}"*`);
    let rows = run(quoted.join(' AND '));
    if (rows.length === 0 && quoted.length > 1) rows = run(quoted.join(' OR '));
    return rows.filter((r) => live.has(r.id)).slice(0, limit).map((r) => toHit(r, terms));
  } finally {
    db.close();
  }
}

/** Zero-dependency BM25 over the same chunks. */
function searchScan(store: Store, terms: string[], id: string | undefined, limit: number): Hit[] {
  const chunks: { c: Chunk; tf: number[]; len: number }[] = [];
  let budget = SCAN_LIMIT_BYTES;
  for (const f of store.archiveFiles()) {
    if (id && f.id !== id) continue;
    if ((budget -= f.bytes) < 0) break;
    const text = store.getArchive(f.id);
    if (text === null) continue;
    for (const c of chunksOf(f.id, text)) {
      const low = c.text.toLowerCase();
      chunks.push({ c, tf: terms.map((t) => low.split(t).length - 1), len: low.length / 6 });
    }
  }
  if (chunks.length === 0) return [];
  const avg = chunks.reduce((a, x) => a + x.len, 0) / chunks.length || 1;
  const idf = terms.map((_, i) => {
    const df = chunks.filter((x) => x.tf[i]! > 0).length;
    return Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5));
  });
  return chunks
    .map((x) => ({ c: x.c, score: x.tf.reduce((s, tf, i) => s + (idf[i]! * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * x.len) / avg)), 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => toHit(x.c, terms));
}

export async function search(store: Store, query: string, opts: { id?: string; limit?: number } = {}): Promise<SearchResult> {
  const terms = queryTerms(query);
  const limit = Math.min(Math.max(opts.limit ?? 5, 1), 20);
  if (terms.length === 0) return { engine: 'scan', hits: [] };
  const sqlite = existsSync(store.dir) ? await loadSqlite() : null;
  if (sqlite) {
    try {
      return { engine: 'fts5', hits: searchFts(store, sqlite, terms, opts.id, limit) };
    } catch (error) {
      store.logError('search:fts5', error);
    }
  }
  return { engine: 'scan', hits: searchScan(store, terms, opts.id, limit) };
}
