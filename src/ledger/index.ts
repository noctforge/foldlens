/** Persistent record of approaches that keep failing, so that no session has to rediscover them. */
import type { Config } from '../core/config.ts';
import { redact } from '../core/redact.ts';
import { byteLen, commandSignature, errorHash, sanitizeInline } from '../core/text.ts';
import type { DeadEnd, SessionEvent, Store, ToolEvent } from '../store/store.ts';

const NOTE_MAX = 200;
const LIST_MAX_BYTES = 4000;

/** A batch header carries signatures sanitized, so entries are filed that way whoever reports them. */
const keyOf = (signature: string): string => sanitizeInline(signature, 140);

const cleanNote = (note: string): string => sanitizeInline(redact(note), NOTE_MAX);

/** Same command and error, or an entry added by hand for the command as a whole. Open ones win over history. */
function lookup(store: Store, signature: string, hash: string): DeadEnd | undefined {
  const mine = store.deadEnds(keyOf(signature)).filter((d) => d.signature === keyOf(signature));
  const exact = mine.find((d) => d.errorHash === hash);
  return exact && exact.fixed === undefined ? exact : (mine.find((d) => d.errorHash === '' && d.fixed === undefined) ?? exact);
}

/**
 * Called for the failure that is last in `events`. The first failures of a command are ordinary
 * work; it becomes a dead end once it has failed the same way `loopThreshold` times. `known` is
 * true if it already was one before this call, possibly in an earlier session.
 */
export function recordFailure(store: Store, sessionId: string, events: SessionEvent[], cfg: Config): { entry: DeadEnd; known: boolean } | undefined {
  const tools = events.filter((e): e is ToolEvent => e.e === 'tool');
  const current = tools.at(-1);
  if (!current || current.ok || !current.h) return undefined;
  const prev = lookup(store, current.s, current.h);
  const known = prev !== undefined && prev.fixed === undefined;
  // Failures from before the command last worked belong to a cause that was fixed.
  const recent = tools.slice(Math.max(0, tools.length - cfg.loopWindow, tools.findLastIndex((e) => e.ok && e.s === current.s) + 1));
  const same = recent.filter((e) => !e.ok && e.h === current.h && e.s === current.s);
  if (!known && same.length < cfg.loopThreshold) return undefined;

  const turn = store.toolCount(sessionId);
  const ec = current.ec ?? prev?.ec;
  const entry: DeadEnd = {
    signature: keyOf(current.s),
    errorHash: prev?.errorHash ?? current.h,
    attempts: (prev?.attempts ?? 0) + (known ? 1 : same.length),
    // A note may sit on a sibling entry: an error pasted by hand rarely hashes like the full output.
    shortNote: prev?.shortNote || (store.deadEnds(keyOf(current.s)).find((d) => d.fixed === undefined && d.shortNote !== '')?.shortNote ?? ''),
    firstTurn: prev?.firstTurn ?? turn - (tools.length - 1 - tools.indexOf(same[0]!)),
    lastTurn: turn,
    firstSeen: prev?.firstSeen ?? same[0]!.t,
    lastSeen: current.t,
    session: sessionId,
    ...(ec ? { ec } : {}),
  };
  store.putDeadEnd(entry);
  return { entry, known };
}

export function knownDeadEnd(store: Store, signature: string, hash: string): DeadEnd | undefined {
  const d = lookup(store, signature, hash);
  return d?.fixed === undefined ? d : undefined;
}

/** The command works now. Entries without an error hash describe an approach, so they stay. */
export function markFixed(store: Store, signature: string): void {
  const key = keyOf(signature);
  for (const d of store.deadEnds(key)) if (d.signature === key && d.errorHash !== '' && d.fixed === undefined) store.putDeadEnd({ ...d, fixed: Date.now() });
}

/**
 * Never creates a second entry for the same thing. For an entry that hooks count, this only sets the
 * note; an approach recorded by hand (no error hash) counts one more attempt each time.
 */
export function addDeadEnd(store: Store, command: string, opts: { error?: string | undefined; note?: string | undefined }): DeadEnd {
  const signature = keyOf(commandSignature(redact(command)));
  if (signature === '') throw new Error('usage: foldlens ledger add [--note TEXT] [--error TEXT] -- COMMAND OR APPROACH');
  const mine = store.deadEnds(signature).filter((d) => d.signature === signature);
  const hash = opts.error ? errorHash(redact(opts.error), signature) : (mine.find((d) => d.fixed === undefined)?.errorHash ?? '');
  const prev = mine.find((d) => d.errorHash === hash);
  const session = store.sessions()[0]?.id ?? '';
  const turn = session ? store.toolCount(session) : 0;
  const now = Date.now();
  const entry: DeadEnd = {
    signature,
    errorHash: hash,
    attempts: (prev?.attempts ?? 0) + (prev && hash !== '' ? 0 : 1),
    shortNote: opts.note ? cleanNote(opts.note) : (prev?.shortNote ?? ''),
    firstTurn: prev?.firstTurn ?? turn,
    lastTurn: turn,
    firstSeen: prev?.firstSeen ?? now,
    lastSeen: now,
    session,
    ...(prev?.ec ? { ec: prev.ec } : {}),
  };
  store.putDeadEnd(entry);
  return entry;
}

export const openDeadEnds = (store: Store): DeadEnd[] => store.deadEnds().filter((d) => d.fixed === undefined);

/** "×14, calls 38-51, ReferenceError: note". Safe to quote: everything goes through sanitizeInline. */
export function describeAttempts(d: DeadEnd): string {
  const calls = d.lastTurn > d.firstTurn ? `, calls ${d.firstTurn}-${d.lastTurn}` : '';
  const ec = d.ec ? `, ${sanitizeInline(d.ec, 40)}` : '';
  return `×${d.attempts}${calls}${ec}${d.shortNote ? `: ${sanitizeInline(d.shortNote, NOTE_MAX)}` : ''}`;
}

const line = (d: DeadEnd): string => `- \`${sanitizeInline(d.signature, 100)}\` ${describeAttempts(d)}`;

export function renderDeadEnds(entries: DeadEnd[]): string {
  const out: string[] = [];
  let bytes = 0;
  for (const d of entries) {
    const l = line(d);
    bytes += byteLen(l) + 1;
    if (bytes > LIST_MAX_BYTES) {
      out.push(`(+${entries.length - out.length} older)`);
      break;
    }
    out.push(l);
  }
  return out.join('\n');
}

export function listDeadEnds(store: Store): string {
  const open = openDeadEnds(store);
  return open.length ? `Dead ends, newest first. Do not retry these unchanged:\n${renderDeadEnds(open)}` : 'no dead ends recorded';
}

/** Exact command first; otherwise any entry whose command or note contains the text. */
export function checkDeadEnd(store: Store, query: string): string {
  const signature = keyOf(commandSignature(redact(query)));
  if (signature === '') throw new Error('usage: foldlens ledger check -- COMMAND OR TEXT');
  const open = openDeadEnds(store);
  const exact = open.filter((d) => d.signature === signature);
  if (exact.length) return `DEAD END, do not retry unchanged:\n${renderDeadEnds(exact)}`;
  const needle = signature.toLowerCase();
  const similar = open.filter((d) => `${d.signature}\n${d.shortNote}`.toLowerCase().includes(needle));
  return similar.length ? `related dead ends:\n${renderDeadEnds(similar)}` : 'no dead end recorded for this';
}
