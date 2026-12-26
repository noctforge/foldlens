import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { realPath } from '../core/platform.ts';
import { sha256, shortHash } from '../core/text.ts';

export const DROPIN_DIR = '.claude/hooks/foldlens';
export const DROPIN_FILE = `${DROPIN_DIR}/foldlens.mjs`;
export const ARCHIVE_ID = /^fl_[a-f0-9]{12}$/;

export const isArchiveId = (id: unknown): id is string => typeof id === 'string' && ARCHIVE_ID.test(id);
export const archiveId = (content: string): string => `fl_${sha256(content).slice(0, 12)}`;

export function safeSessionId(id: unknown): string {
  if (typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(id)) return id;
  return `s-${shortHash(String(id ?? 'unknown'))}`;
}

/** One project, one path: macOS reaches temp folders through /var and /private/var, Windows spells one folder C:\Repo and c:\repo. */
export const real = (p: string): string => {
  try {
    return realPath(p);
  } catch {
    return resolve(p);
  }
};

/**
 * Commands that Claude runs in a shell get no CLAUDE_PROJECT_DIR. There the committed copy knows its
 * own project: a recall hint must find the archive from a subfolder and from a worktree too.
 */
export function projectDirFrom(cwd?: string): string {
  const self = process.argv[1] === undefined ? '' : real(process.argv[1]).replaceAll('\\', '/');
  const own = self.endsWith(`/${DROPIN_FILE}`) ? self.slice(0, -DROPIN_FILE.length - 1) : '';
  return real(process.env['CLAUDE_PROJECT_DIR'] || cwd || own || process.cwd());
}

export const hasDropIn = (projectDir: string): boolean => existsSync(join(projectDir, DROPIN_FILE));

/** True when this very process is the committed drop-in copy. */
export function runningAsDropIn(projectDir: string): boolean {
  const self = process.argv[1];
  return self !== undefined && real(self) === real(join(projectDir, DROPIN_FILE));
}

/**
 * Local: outside the repo, so nothing can be committed by accident.
 * Cloud or drop-in: inside the repo (gitignored), because $HOME is not the project's there.
 */
export function storeDir(project: string): string {
  const projectDir = real(project);
  const root = process.env['FOLDLENS_HOME'];
  if (!root && (process.env['CLAUDE_CODE_REMOTE'] === 'true' || hasDropIn(projectDir))) return join(projectDir, '.foldlens');
  const slug = basename(projectDir).replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 40) || 'project';
  return join(root || join(homedir(), '.foldlens'), 'projects', `${slug}-${shortHash(projectDir)}`);
}
