/**
 * Plain files are the source of truth, in every mode: verbatim payloads plus append-only JSONL.
 * Parallel hook processes only ever append or create, so there are no locks and nothing to corrupt.
 * SQLite/FTS5 is an optional search index built from these files on demand (see search.ts).
 */
import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '../core/redact.ts';
import { byteLen } from '../core/text.ts';
import { archiveId, isArchiveId, safeSessionId, storeDir } from './paths.ts';

export interface ToolEvent {
  e: 'tool';
  t: number;
  /** Tool name. */
  n: string;
  /** Command or file signature. */
  s: string;
  ok: boolean;
  /** Bytes produced, bytes Claude Code would have shown, bytes actually shown. */
  raw: number;
  nat: number;
  out: number;
  /** Normalised error hash, content hash, edit hash. */
  h?: string;
  c?: string;
  eh?: string;
  /** File path. */
  f?: string;
  /** Archive id and folder name when folded. */
  id?: string;
  fd?: string;
  /** Error class such as TypeError or TS2345. */
  ec?: string;
  /** Context tokens, sampled from the transcript. */
  ctx?: number;
}
export type SessionEvent =
  | ToolEvent
  | { e: 'alert'; t: number; k: string; kind: string; bytes: number }
  | { e: 'compact'; t: number }
  | { e: 'summary'; t: number; tools: number; folds: number; saved: number; failures: number; alerts: number };

export type GuardEvent = { e: 'fold' | 'expand'; t: number; id: string; s: string };
export interface ArchiveMeta {
  id: string;
  t: number;
  bytes: number;
  lines: number;
  folder: string;
  s: string;
}

export function readTail(path: string, maxBytes: number): string {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return '';
  }
  try {
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8', 0, n);
    return start === 0 ? text : text.slice(text.indexOf('\n') + 1);
  } finally {
    closeSync(fd);
  }
}

export function parseJsonl<T>(text: string): T[] {
  const out: T[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // A torn or foreign line must never take the rest of the journal down.
    }
  }
  return out;
}

export class Store {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  static forProject(projectDir: string): Store {
    return new Store(storeDir(projectDir));
  }

  private path(...parts: string[]): string {
    return join(this.dir, ...parts);
  }

  private ensure(sub = ''): void {
    const dir = this.path(sub);
    if (existsSync(dir)) {
      if (lstatSync(dir).isSymbolicLink()) throw new Error('store directory is a symlink');
      return;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Belt and braces: the store ignores itself even if the repo's .gitignore was never updated.
    if (!existsSync(this.path('.gitignore'))) writeFileSync(this.path('.gitignore'), '*\n', { mode: 0o600 });
  }

  private append(file: string, record: unknown, sub = ''): void {
    this.ensure(sub);
    // Second line of defence: every string is redacted before serialisation, whatever the caller did.
    const line = JSON.stringify(record, (_k, v: unknown) => (typeof v === 'string' ? redact(v) : v));
    appendFileSync(this.path(sub, file), `${line}\n`, { mode: 0o600 });
  }

  // --- archives -----------------------------------------------------------------------------

  /** Redacts, then stores. The id addresses the stored bytes, so it can always be re-verified. */
  putArchive(raw: string, meta: { folder: string; s: string }): string {
    const text = redact(raw);
    const id = archiveId(text);
    this.ensure('archive');
    const file = this.path('archive', `${id}.txt`);
    if (existsSync(file)) {
      if (this.getArchive(id) !== text) throw new Error(`archive id collision for ${id}`);
      return id;
    }
    const tmp = this.path('archive', `.${id}.${process.pid}.tmp`);
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
    const record: ArchiveMeta = { id, t: Date.now(), bytes: byteLen(text), lines: text.split('\n').length, folder: meta.folder, s: meta.s };
    this.append('archives.jsonl', record);
    return id;
  }

  getArchive(id: string): string | null {
    if (!isArchiveId(id)) throw new Error('invalid archive id: expected fl_ followed by 12 hex characters');
    const file = this.path('archive', `${id}.txt`);
    try {
      if (!lstatSync(file).isFile()) return null;
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  }

  archiveFiles(): { id: string; mtime: number; bytes: number }[] {
    let names: string[];
    try {
      names = readdirSync(this.path('archive'));
    } catch {
      return [];
    }
    return names
      .map((n) => n.replace(/\.txt$/, ''))
      .filter(isArchiveId)
      .map((id) => {
        const st = statSync(this.path('archive', `${id}.txt`));
        return { id, mtime: st.mtimeMs, bytes: st.size };
      })
      .sort((a, b) => b.mtime - a.mtime);
  }

  archiveMeta(): Map<string, ArchiveMeta> {
    return new Map(parseJsonl<ArchiveMeta>(readTail(this.path('archives.jsonl'), 4 << 20)).map((m) => [m.id, m]));
  }

  // --- journals -----------------------------------------------------------------------------

  appendEvent(sessionId: string, event: SessionEvent): void {
    this.append(`${safeSessionId(sessionId)}.jsonl`, event, 'sessions');
    // One byte per alert: the cap must hold even after old alerts leave the journal tail.
    if (event.e === 'alert') appendFileSync(this.path('sessions', `${safeSessionId(sessionId)}.alerts`), '.', { mode: 0o600 });
  }

  alertCount(sessionId: string): number {
    return statSync(this.path('sessions', `${safeSessionId(sessionId)}.alerts`), { throwIfNoEntry: false })?.size ?? 0;
  }

  events(sessionId: string, maxBytes = 128 * 1024): SessionEvent[] {
    return parseJsonl<SessionEvent>(readTail(this.path('sessions', `${safeSessionId(sessionId)}.jsonl`), maxBytes));
  }

  sessions(): { id: string; path: string; mtime: number }[] {
    try {
      return readdirSync(this.path('sessions'))
        .filter((n) => n.endsWith('.jsonl'))
        .map((n) => ({ id: n.slice(0, -6), path: this.path('sessions', n), mtime: statSync(this.path('sessions', n)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
    } catch {
      return [];
    }
  }

  appendGuard(event: GuardEvent): void {
    this.append('guard.jsonl', event);
  }

  guardEvents(): GuardEvent[] {
    return parseJsonl<GuardEvent>(readTail(this.path('guard.jsonl'), 64 * 1024));
  }

  /** Records that the agent needed text a fold had removed. */
  recordExpand(id: string): void {
    const fold = this.guardEvents().findLast((g) => g.e === 'fold' && g.id === id);
    const s = fold?.s ?? this.archiveMeta().get(id)?.s;
    if (s !== undefined) this.appendGuard({ e: 'expand', t: Date.now(), id, s });
  }

  // --- checkpoints --------------------------------------------------------------------------

  writeCheckpoint(sessionId: string, markdown: string): void {
    this.ensure('checkpoints');
    writeFileSync(this.path('checkpoints', `${safeSessionId(sessionId)}.md`), redact(markdown), { mode: 0o600 });
  }

  readCheckpoint(sessionId?: string): string | null {
    try {
      const dir = this.path('checkpoints');
      const name = sessionId
        ? `${safeSessionId(sessionId)}.md`
        : readdirSync(dir)
            .filter((n) => n.endsWith('.md'))
            .sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs)[0];
      return name ? readFileSync(join(dir, name), 'utf8') : null;
    } catch {
      return null;
    }
  }

  addNote(note: string): void {
    this.append('notes.jsonl', { t: Date.now(), note: note.slice(0, 600) });
  }

  notesSince(t: number): string[] {
    return parseJsonl<{ t: number; note: string }>(readTail(this.path('notes.jsonl'), 64 * 1024))
      .filter((n) => n.t >= t)
      .map((n) => n.note);
  }

  logError(where: string, error: unknown): void {
    try {
      const path = this.path('errors.jsonl');
      if (existsSync(path) && statSync(path).size > 256 * 1024) return;
      this.append('errors.jsonl', { t: Date.now(), where, error: String(error instanceof Error ? error.message : error).slice(0, 300) });
    } catch {
      // Logging is best effort. Never let it turn into a failure of its own.
    }
  }

  // --- retention ----------------------------------------------------------------------------

  /** Deletes archives and session journals older than the cutoff. Returns the number removed. */
  prune(olderThanDays: number): number {
    const cutoff = Date.now() - olderThanDays * 86_400_000;
    let removed = 0;
    for (const a of this.archiveFiles()) {
      if (a.mtime >= cutoff) continue;
      rmSync(this.path('archive', `${a.id}.txt`), { force: true });
      removed++;
    }
    for (const s of this.sessions()) {
      if (s.mtime >= cutoff) continue;
      rmSync(s.path, { force: true });
      rmSync(s.path.replace(/\.jsonl$/, '.alerts'), { force: true });
      removed++;
    }
    if (removed > 0) this.dropIndex();
    return removed;
  }

  dropIndex(): void {
    for (const suffix of ['', '-wal', '-shm']) rmSync(this.path(`index.db${suffix}`), { force: true });
  }

  purge(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
