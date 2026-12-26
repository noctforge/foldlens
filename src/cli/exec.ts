import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { Config } from '../core/config.ts';
import { nativeShownBytes } from '../core/native.ts';
import { WINDOWS } from '../core/platform.ts';
import { killTree, launch } from '../core/program.ts';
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

/** After a kill, a process that left the tree can hold the pipes open for ever. */
const KILL_GRACE_MS = 5000;

/** Starts an argument vector without a shell. Never rejects: a program that cannot start is code 126 or 127. */
export function capture(opts: { cmd: string; args: string[]; cwd: string; timeoutMs: number; maxBytes: number }): Promise<Captured> {
  const { cmd, args, cwd, timeoutMs, maxBytes } = opts;
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let note = '';
    const missing = (why: string): void => resolve({ code: 127, output: '', note: `[cannot start: ${why}. Note: no shell is involved, so pipes and globs are not interpreted]` });
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      const plan = launch(cmd, args, cwd);
      if (!plan) return missing('ENOENT');
      // A group of its own lets killTree reach the grandchildren. Windows has no groups, and `detached` would open a console window.
      child = spawn(plan.file, plan.args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'], detached: !WINDOWS, windowsHide: true, windowsVerbatimArguments: plan.verbatim });
    } catch (e) {
      return resolve({ code: 126, output: '', note: `[cannot start: ${(e as Error).message}]` });
    }
    let grace: NodeJS.Timeout | undefined;
    const finish = (code: number): void => {
      clearTimeout(timer);
      clearTimeout(grace);
      resolve({ code, output: Buffer.concat(chunks).toString('utf8'), note });
    };
    const kill = (): void => {
      killTree(child);
      grace ??= setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish(137);
      }, KILL_GRACE_MS);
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
      clearTimeout(grace);
      missing(e.code ?? e.message);
    });
    child.on('close', (c, signal) => {
      // Windows has no signals: a process that was killed reports exit code 1.
      finish(WINDOWS && grace && c !== 0 ? 137 : (c ?? (signal ? 137 : 1)));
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
