import { spawn } from 'node:child_process';
import type { Config } from '../core/config.ts';
import { nativeShownBytes } from '../core/native.ts';
import { redact } from '../core/redact.ts';
import { byteLen, commandSignature } from '../core/text.ts';
import { foldOrBound } from '../folders/index.ts';
import type { Store } from '../store/store.ts';

export interface ExecResult {
  code: number;
  text: string;
}

export interface Captured {
  code: number;
  output: string;
  /** Why the run ended early, if it did. */
  note: string;
}

/** Starts an argument vector without a shell. Never rejects: a program that cannot start is code 127. */
export function capture(opts: { cmd: string; args: string[]; cwd: string; timeoutMs: number; maxBytes: number }): Promise<Captured> {
  const { cmd, args, cwd, timeoutMs, maxBytes } = opts;
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let note = '';
    const detached = process.platform !== 'win32';
    const child = spawn(cmd, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'], detached });
    const kill = (): void => {
      try {
        // The group, so that grandchildren (test workers, headless browsers) stop as well.
        if (detached && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    };
    const timer = setTimeout(() => {
      note = `[timed out after ${Math.round(timeoutMs / 1000)}s]`;
      kill();
    }, timeoutMs);
    const onData = (b: Buffer): void => {
      if (size >= maxBytes) return;
      chunks.push(b.subarray(0, maxBytes - size));
      size += b.length;
      if (size >= maxBytes) {
        note = `[output capped at ${maxBytes} bytes; command stopped]`;
        kill();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: 127, output: '', note: `[cannot start: ${e.code ?? e.message}. Note: no shell is involved, so pipes and globs are not interpreted]` });
    });
    child.on('close', (c, signal) => {
      clearTimeout(timer);
      resolve({ code: c ?? (signal ? 137 : 1), output: Buffer.concat(chunks).toString('utf8'), note });
    });
  });
}

/**
 * Runs an argument vector without a shell and folds what it prints. Unlike a hook, this also works
 * for failing commands, whose output Claude Code cuts at 10KB and does not let hooks replace.
 */
export async function execFolded(opts: { cmd: string; args: string[]; cwd: string; timeoutMs: number; cfg: Config; store: Store; recall: (id: string) => string }): Promise<ExecResult> {
  const { cmd, args, cwd, timeoutMs, cfg, store, recall } = opts;
  const { code, output, note } = await capture({ cmd, args, cwd, timeoutMs, maxBytes: cfg.maxInputBytes });

  const command = redact([cmd, ...args].join(' '));
  const signature = commandSignature(command);
  const { text } = foldOrBound(
    { text: output, signature, command, nativeBytes: nativeShownBytes(byteLen(output), code === 0 ? 'bash' : 'bash-failed'), persisted: false, recall },
    cfg,
    store,
  );
  return { code, text: [`[exit ${code}]`, note, text].filter(Boolean).join('\n') };
}
