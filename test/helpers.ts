import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { DEFAULTS, type Config } from '../src/core/config.ts';
import { planFold, type FoldRequest } from '../src/folders/index.ts';
import { handleHook } from '../src/hooks/handlers.ts';
import { Store } from '../src/store/store.ts';

export const recall = (id: string): string => `fl_read id=${id}`;
export const cfg = (over: Partial<Config> = {}): Config => ({ ...DEFAULTS, ...over });

export function fold(text: string, over: Partial<FoldRequest> = {}) {
  return planFold({ text, signature: 'test', nativeBytes: Buffer.byteLength(text), recall, ...over }, DEFAULTS);
}

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'foldlens-test-'));
  // Windows keeps a folder busy for a moment after the last process in it has ended.
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** On Windows a junction, which needs no special rights. Elsewhere the type is ignored. */
export const linkDir = (target: string, path: string): void => symlinkSync(target, path, 'junction');

/** File links need administrator rights or developer mode on Windows. False if this user may not create one; never in CI. */
export function linkFile(t: TestContext, target: string, path: string): boolean {
  try {
    symlinkSync(target, path, 'file');
    return true;
  } catch (e) {
    if (process.platform !== 'win32' || (e as NodeJS.ErrnoException).code !== 'EPERM' || process.env['CI']) throw e;
    t.diagnostic('file symlinks not checked: this Windows user may not create them');
    return false;
  }
}

/** From PowerShell, plain `bash` may be the WSL one, which sees other paths. Claude Code uses Git Bash. */
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
export const BASH = process.platform === 'win32' && existsSync(GIT_BASH) ? GIT_BASH : 'bash';

/** A project whose store lives in a temp dir, plus helpers that go through the real hook handler. */
export function project(t: TestContext) {
  const dir = tempDir(t);
  const before = { home: process.env['FOLDLENS_HOME'], project: process.env['CLAUDE_PROJECT_DIR'] };
  process.env['FOLDLENS_HOME'] = join(dir, 'home');
  process.env['CLAUDE_PROJECT_DIR'] = dir;
  t.after(() => {
    for (const [k, v] of [['FOLDLENS_HOME', before.home], ['CLAUDE_PROJECT_DIR', before.project]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const send = (event: Record<string, unknown>): any => {
    const out = handleHook(JSON.stringify({ session_id: 'sess-1', cwd: dir, ...event }));
    return out === '' ? null : JSON.parse(out).hookSpecificOutput;
  };
  return {
    dir,
    store: Store.forProject(dir),
    send,
    bash: (command: string, stdout: string, extra: Record<string, unknown> = {}) =>
      send({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command }, tool_response: { stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false }, ...extra }),
    fail: (command: string, error: string) => send({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command }, error, is_interrupt: false }),
    read: (file: string, content: string, input: Record<string, unknown> = {}) =>
      send({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: file, ...input }, tool_response: { type: 'text', file: { filePath: file, content, numLines: content.split('\n').length, startLine: 1, totalLines: content.split('\n').length } } }),
    edit: (file: string, a: string, b: string) => send({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: file, old_string: a, new_string: b }, tool_response: { filePath: file } }),
  };
}

export function allBytes(dir: string): string {
  let out = '';
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    out += statSync(p).isDirectory() ? allBytes(p) : readFileSync(p, 'latin1');
  }
  return out;
}
