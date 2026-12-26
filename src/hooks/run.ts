import { readFileSync, writeSync } from 'node:fs';
import { handleHook } from './handlers.ts';

function writeAll(text: string): void {
  const buf = Buffer.from(text, 'utf8');
  let off = 0;
  for (let spins = 0; off < buf.length && spins < 10_000; ) {
    try {
      off += writeSync(1, buf, off);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
      spins++;
    }
  }
}

/** Strict fail-open: whatever happens, exit 0 and print either valid JSON or nothing. */
export function runHook(): void {
  process.exitCode = 0;
  try {
    const out = handleHook(readFileSync(0, 'utf8'));
    if (out !== '') writeAll(out);
  } catch {
    // Silence is the contract: no output means Claude Code proceeds as if FoldLens were absent.
  }
}
