/**
 * Plain files are the source of truth, in every mode: verbatim payloads plus append-only JSONL.
 * Parallel hook processes only ever append or create, so there are no locks and nothing to corrupt.
 * SQLite/FTS5 is an optional search index built from these files on demand (see search.ts).
 */
import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFile } from '../core/platform.ts';
import { redact } from '../core/redact.ts';
import { byteLen, shortHash } from '../core/text.ts';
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
  /** Subagent that made the call. */
  ag?: string;
  /** What Claude was shown in full (see putView), so that a later repeat can be compared with it. */
  v?: string;
  /** Id that the full output has, or would have, in the archive. */
  src?: string;
  /** Tool use id, to find the call in the transcript again. */
  u?: string;
  /** Shown as a repeat: only the changes, or a pointer. */
  rp?: 1;
  /** Unique journal identity and dependency of a reconstructible delta. */
  rid?: string;
  parent?: string;
  /** Full comparison view reconstructed from this delta, not directly shown. */
  rv?: string;

}
export type SessionEvent =
  | ToolEvent
  | { e: 'alert'; t: number; k: string; kind: string; bytes: number }
  | { e: 'compact'; t: number }
  | { e: 'summary'; t: number; tools: number; folds: number; saved: number; failures: number; alerts: number };

export type GuardEvent = { e: 'fold' | 'expand' | 'pass'; t: number; id: string; s: string };
export interface ArchiveMeta {
  id: string;
  t: number;
  bytes: number;
  lines: number;
  folder: string;
  s: string;
}

/** One approach that keeps failing. `errorHash` is empty for entries added by hand without an error. */
export interface DeadEnd {
  signature: string;
  errorHash: string;
  attempts: number;
  shortNote: string;
  /** Tool calls counted from the start of the session that saw them, as in the journal. */
  firstTurn: number;
  lastTurn: number;
  firstSeen: number;
  lastSeen: number;
  /** Session of the latest attempt. */
  session: string;
  /** Machine-shaped error class such as TypeError. */
  ec?: string;
  /** When the same command later succeeded. A fixed entry is history, not a warning. */
  fixed?: number;
}

const isDeadEnd = (v: unknown): v is DeadEnd => {
  if (typeof v !== 'object' || v === null) return false;
  const d = v as Record<string, unknown>;
  return (
    ['signature', 'errorHash', 'shortNote', 'session'].every((k) => typeof d[k] === 'string') &&
    ['attempts', 'firstTurn', 'lastTurn', 'firstSeen', 'lastSeen'].every((k) => typeof d[k] === 'number' && Number.isFinite(d[k])) &&
    (d['ec'] === undefined || typeof d['ec'] === 'string') &&
    (d['fixed'] === undefined || typeof d['fixed'] === 'number') &&
    d['signature'] !== '' &&
    /^(?:[a-f0-9]{12})?$/.test(d['errorHash'] as string)
  );
};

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

/**
 * Never through a link: a dangling one looks like a missing file, and writing would create its
 * target. `wx` alone prevents that everywhere but on Windows.
 */
export function ignoreSelf(dir: string): void {
  const file = join(dir, '.gitignore');
  if (lstatSync(file, { throwIfNoEntry: false })) return;
  try {
    writeFileSync(file, '*\n', { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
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
    ignoreSelf(this.dir);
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
    try {
      replaceFile(tmp, file);
    } catch (e) {
      // Another hook stored the same bytes and still has the file open.
      if (this.getArchive(id) !== text) throw e;
    }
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

  /**
   * What Claude was shown, kept for a few days as the base for repeats. Apart from the archives, so
   * that searches do not find everything twice. The caller has made sure that it holds no secret.
   */
  putView(text: string): string {
    const hash = shortHash(text);
    this.ensure('views');
    const file = this.path('views', `${hash}.txt`);
    if (this.getView(hash) === text) return hash;
    const tmp = this.path('views', `.${hash}.${process.pid}.tmp`);
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    try {
      replaceFile(tmp, file);
    } catch (e) {
      if (this.getView(hash) !== text) throw e;
    }
    return hash;
  }

  getView(hash: string): string | null {
    if (!/^[a-f0-9]{12}$/.test(hash)) return null;
    const file = this.path('views', `${hash}.txt`);
    try {
      if (!lstatSync(file).isFile()) return null;
      const text = readFileSync(file, 'utf8');
      return shortHash(text) === hash ? text : null;
    } catch {
      return null;
    }
  }

  /** Whatever the retention: a view is of no use once its session is over. */
  pruneViews(olderThanDays = 2): void {
    const cutoff = Date.now() - olderThanDays * 86_400_000;
    let names: string[];
    try {
      names = readdirSync(this.path('views'));
    } catch {
      return;
    }
    for (const n of names) {
      const file = this.path('views', n);
      if ((lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? cutoff) < cutoff) rmSync(file, { force: true });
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

  /** Tool calls journaled so far, beyond the tail that events() reads. */
  toolCount(sessionId: string): number {
    return this.events(sessionId, 16 << 20).filter((e) => e.e === 'tool').length;
  }

  // --- dead ends ----------------------------------------------------------------------------

  /**
   * One small file per (signature, error), replaced atomically. Unlike a journal it cannot be
   * flooded by one loop, and two racing hooks can at worst lose one count.
   */
  putDeadEnd(d: DeadEnd): void {
    this.ensure('dead_ends');
    const name = `${shortHash(d.signature)}-${d.errorHash || 'any'}.json`;
    const tmp = this.path('dead_ends', `.${name}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(d, (_k, v: unknown) => (typeof v === 'string' ? redact(v) : v)), { mode: 0o600, flag: 'wx' });
    replaceFile(tmp, this.path('dead_ends', name));
  }

  /** Newest first. With a signature, only that command's entries are opened. */
  deadEnds(signature?: string): DeadEnd[] {
    let names: string[];
    try {
      names = readdirSync(this.path('dead_ends'));
    } catch {
      return [];
    }
    const prefix = signature === undefined ? '' : `${shortHash(signature)}-`;
    return names
      .filter((n) => /^[a-f0-9]{12}-(?:any|[a-f0-9]{12})\.json$/.test(n) && n.startsWith(prefix))
      .flatMap((n) => {
        try {
          const file = this.path('dead_ends', n);
          if (!lstatSync(file).isFile()) return [];
          const d: unknown = JSON.parse(readFileSync(file, 'utf8'));
          return isDeadEnd(d) ? [d] : [];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.lastSeen - a.lastSeen);
  }

  // --- handoff ------------------------------------------------------------------------------

  /** What was stated explicitly for the handoff, so that a refresh does not lose it. */
  readHandoff(): unknown {
    try {
      return JSON.parse(readFileSync(this.path('handoff.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  writeHandoff(state: object): void {
    this.ensure();
    const tmp = this.path(`.handoff.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(state, (_k, v: unknown) => (typeof v === 'string' ? redact(v) : v)), { mode: 0o600 });
    replaceFile(tmp, this.path('handoff.json'));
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

  /** Deletes archives, session journals and dead ends older than the cutoff. Returns the number removed. */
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
    for (const d of this.deadEnds()) {
      if (d.lastSeen >= cutoff) continue;
      rmSync(this.path('dead_ends', `${shortHash(d.signature)}-${d.errorHash || 'any'}.json`), { force: true });
      removed++;
    }
    if (removed > 0) this.dropIndex();
    return removed;
  }

  dropIndex(): void {
    for (const suffix of ['', '-wal', '-shm']) rmSync(this.path(`index.db${suffix}`), { force: true, maxRetries: 3 });
  }

  purge(): void {
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
