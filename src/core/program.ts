/**
 * How to start and stop a program from an argument vector, without `shell: true`. Elsewhere the
 * system does all of this. On Windows it runs only .exe files, looks in the current folder first,
 * and stops one process instead of the tree.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { WINDOWS } from './platform.ts';

export interface Launch {
  file: string;
  args: string[];
  /** The last argument is a finished cmd.exe command line. */
  verbatim: boolean;
}

/** What the look-up needs from the system; replaced in tests. */
export interface Host {
  env: Record<string, string | undefined>;
  isFile: (path: string) => boolean;
  read: (path: string) => string;
}

const HOST: Host = {
  env: process.env,
  // Not stat: it fails on Store aliases such as pwsh.exe, which do start.
  isFile: (p) => lstatSync(p, { throwIfNoEntry: false })?.isDirectory() === false,
  read: (p) => readFileSync(p, 'utf8'),
};

const EXTENSIONS = ['.com', '.exe', '.bat', '.cmd'];
const system32 = (name: string, env: Host['env'] = process.env): string => win32.join(env['SystemRoot'] ?? 'C:\\Windows', 'System32', name);

/** PATH only, never the current folder: a repository could contain its own git.exe. */
export function findOnWindows(cmd: string, cwd: string, host: Host = HOST): string | null {
  const names = EXTENSIONS.includes(win32.extname(cmd).toLowerCase()) ? [cmd] : EXTENSIONS.map((e) => cmd + e);
  const isPath = /[\\/:]/.test(cmd);
  const dirs = isPath ? [cwd] : (host.env['PATH'] ?? '').split(';').map((d) => d.replaceAll('"', '').trim()).filter((d) => win32.isAbsolute(d));
  for (const dir of dirs) {
    for (const name of names) {
      const file = win32.resolve(dir, name);
      try {
        if (host.isFile(file)) return file;
      } catch {
        // An unreadable PATH entry is not a reason to stop looking.
      }
    }
  }
  return null;
}

/** The script behind an npm, pnpm or yarn shim. With NODE_PATH the shim does more than start it. */
export function shimTarget(file: string, text: string): string | null {
  if (text.length > 8192 || /NODE_PATH/.test(text)) return null;
  const m = /(?:"%_prog%"|"%~dp0\\node\.exe")\s+"%(?:~dp0|dp0%)\\([^"%\r\n]+)"\s+%\*/.exec(text);
  if (!m || (m[0].startsWith('"%_prog%"') && !/"_prog=node"/.test(text))) return null;
  return win32.join(win32.dirname(file), m[1]!);
}

/**
 * cmd.exe has no quoting that holds in every batch file: a script may unquote its arguments and
 * parse them again. So characters with a meaning there are refused, not escaped.
 */
function batchLine(file: string, args: string[]): string {
  const name = win32.basename(file);
  if (/["%\r\n]/.test(file)) throw new Error(`the path of ${name} contains characters that cmd.exe would interpret`);
  const bad = args.findIndex((a) => /["%!^&|<>()\r\n\0]/.test(a));
  if (bad >= 0) throw new Error(`${name} is a batch file, and argument ${bad + 1} contains a character that cmd.exe would interpret (one of "%!^&|<>() or a line break). Start the program behind it directly, for example node SCRIPT.js`);
  const quoted = args.map((a) => (a === '' || /[\s,;=]/.test(a) ? `"${a.replace(/\\+$/, '$&$&')}"` : a));
  return `"${[`"${file}"`, ...quoted].join(' ')}"`;
}

/** Null if there is no such program. Throws if it exists but cannot be started safely. */
export function launchOnWindows(cmd: string, args: string[], cwd: string, host: Host = HOST): Launch | null {
  const file = findOnWindows(cmd, cwd, host);
  if (file === null) return null;
  if (!/\.(?:bat|cmd)$/i.test(file)) return { file, args, verbatim: false };
  const script = shimTarget(file, host.read(file));
  if (script !== null && host.isFile(script)) {
    const near = win32.join(win32.dirname(file), 'node.exe');
    return { file: host.isFile(near) ? near : (findOnWindows('node.exe', cwd, host) ?? process.execPath), args: [script, ...args], verbatim: false };
  }
  // cmd.exe would warn and then run in C:\Windows instead.
  if (cwd.startsWith('\\\\')) throw new Error(`${win32.basename(file)} is a batch file and cannot run in the network folder: map it to a drive letter`);
  return { file: system32('cmd.exe', host.env), args: ['/d', '/s', '/v:off', '/c', batchLine(file, args)], verbatim: true };
}

export function launch(cmd: string, args: string[], cwd: string): Launch | null {
  return WINDOWS ? launchOnWindows(cmd, args, cwd) : { file: cmd, args, verbatim: false };
}

/** Grandchildren (test workers, headless browsers) stop as well. `child` leads its own group except on Windows. */
export function killTree(child: ChildProcess): void {
  const alone = (): void => void child.kill('SIGKILL');
  try {
    if (child.pid === undefined) return;
    if (!WINDOWS) return void process.kill(-child.pid, 'SIGKILL');
    const killer = spawn(system32('taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    killer.on('error', alone);
    killer.on('close', (code) => code !== 0 && alone());
  } catch {
    // Already gone.
  }
}
