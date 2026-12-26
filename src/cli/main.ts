import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { renderBench, runLoop, runScenarios } from '../bench/bench.ts';
import { overnightTranscript } from '../bench/fixtures.ts';
import { checkpointFor } from '../checkpoint/index.ts';
import { loadConfig } from '../core/config.ts';
import { fmtBytes } from '../core/text.ts';
import { VERSION } from '../core/version.ts';
import { recallHint } from '../hooks/handlers.ts';
import { runHook } from '../hooks/run.ts';
import { serveMcp } from '../mcp/server.ts';
import { projectDirFrom } from '../store/paths.ts';
import { Store } from '../store/store.ts';
import { analyze } from '../xray/analyze.ts';
import { findTranscript, loadSession, parseTranscript } from '../xray/model.ts';
import { renderMarkdown, renderText, toJson } from '../xray/render.ts';
import { doctor } from './doctor.ts';
import { execFolded } from './exec.ts';
import { CLAUDE_MD_SNIPPET, initCloud } from './init-cloud.ts';
import { readArchive, searchArchives } from './recall.ts';

const HELP = `FoldLens ${VERSION}: quota X-Ray, output folding and loop breaker for Claude Code

  foldlens xray [path] [--json|--md] [--sample]   where the quota went
  foldlens init-cloud [--claude-md] [--dry-run]   add the hooks to this repo for cloud sessions;
                                                  --claude-md also tells Claude when to use exec
  foldlens doctor                                 check Node, search, hook latency, config
  foldlens bench                                  offline benchmark
  foldlens purge [--older-than DAYS] [--dry-run]  delete this project's archive
  foldlens read ID [--lines A-B] [--grep TEXT]    show an archived output
  foldlens search TEXT [--id ID] [--limit N]      search archived outputs
  foldlens exec [--timeout S] -- CMD [ARGS...]    run a command, print folded output
  foldlens checkpoint [--note TEXT]               show the checkpoint or add a note

Internal: foldlens hook (stdin JSON), foldlens mcp (stdio server)
`;

const print = (s: string): void => void process.stdout.write(s.endsWith('\n') ? s : `${s}\n`);

/** The bundle that is running, or dist/ when started from source. */
function bundlePath(): string | null {
  const self = fileURLToPath(import.meta.url);
  if (self.endsWith('.mjs')) return self;
  const built = fileURLToPath(new URL('../../dist/foldlens.mjs', import.meta.url));
  return existsSync(built) ? built : null;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const projectDir = projectDirFrom();
  const store = Store.forProject(projectDir);
  const { config } = loadConfig(projectDir);

  switch (command) {
    case 'xray': {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { json: { type: 'boolean' }, md: { type: 'boolean' }, sample: { type: 'boolean' } } });
      const session = values.sample ? parseTranscript(overnightTranscript(), '(built-in sample)') : loadSession(positionals[0], projectDir, store);
      const report = analyze(session, config);
      print(values.json ? toJson(report) : values.md ? renderMarkdown(report) : renderText(report));
      return 0;
    }
    case 'init-cloud': {
      const { values } = parseArgs({ args: rest, options: { 'dry-run': { type: 'boolean' }, 'claude-md': { type: 'boolean' } } });
      const bundle = bundlePath();
      if (!bundle) throw new Error('dist/foldlens.mjs is missing: run "npm run build" first');
      const plan = initCloud(projectDir, readFileSync(bundle), { dryRun: values['dry-run'] === true, claudeMd: values['claude-md'] === true });
      print(`${values['dry-run'] ? 'Dry run, nothing written' : 'Done'} in ${projectDir}`);
      for (const a of plan.actions) print(`  ${a}`);
      for (const w of plan.warnings) print(`  WARNING: ${w}`);
      if (!values['claude-md']) print(`\nOptional: add this to CLAUDE.md so that Claude uses exec for heavy commands (or run again with --claude-md):\n\n${CLAUDE_MD_SNIPPET}`);
      if (!values['dry-run']) print(`\nNext: git add ${plan.files.join(' ')} && git commit -m "Add FoldLens hooks" && git push\nNew cloud sessions on this repo then load the hooks on their own.`);
      return 0;
    }
    case 'doctor': {
      const checks = await doctor(projectDir, bundlePath());
      const icon = { ok: 'ok  ', warn: 'WARN', fail: 'FAIL' };
      for (const c of checks) print(`${icon[c.status]} ${c.name}: ${c.detail}`);
      const failed = checks.filter((c) => c.status === 'fail').length;
      print(failed ? `\n${failed} problem(s) found` : '\nAll good');
      return failed ? 1 : 0;
    }
    case 'bench':
      print(renderBench(runScenarios(config), runLoop(), config));
      return 0;
    case 'purge': {
      const { values } = parseArgs({ args: rest, options: { 'older-than': { type: 'string' }, 'dry-run': { type: 'boolean' } } });
      const files = store.archiveFiles();
      const total = files.reduce((a, f) => a + f.bytes, 0);
      if (values['older-than'] !== undefined) {
        const days = Number(values['older-than']);
        if (values['older-than'].trim() === '' || !(days >= 0)) throw new Error('--older-than needs a number of days');
        const old = files.filter((f) => f.mtime < Date.now() - days * 86_400_000).length;
        print(values['dry-run'] ? `would delete ${old} archives older than ${days} days` : `deleted ${store.prune(days)} files older than ${days} days`);
      } else if (values['dry-run']) print(`would delete ${files.length} archives (${fmtBytes(total)}) and all journals in ${store.dir}`);
      else {
        const existed = existsSync(store.dir) && statSync(store.dir).isDirectory();
        store.purge();
        print(existed ? `deleted ${files.length} archives (${fmtBytes(total)}) and all journals in ${store.dir}` : 'nothing to delete');
      }
      return 0;
    }
    case 'read': {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { lines: { type: 'string' }, grep: { type: 'string' } } });
      print(readArchive(store, positionals[0] ?? '', values));
      return 0;
    }
    case 'search': {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { id: { type: 'string' }, limit: { type: 'string' } } });
      print(await searchArchives(store, positionals.join(' '), { id: values.id, limit: values.limit ? Number(values.limit) || undefined : undefined }));
      return 0;
    }
    case 'exec': {
      const split = rest.indexOf('--');
      const { values } = parseArgs({ args: split < 0 ? [] : rest.slice(0, split), options: { timeout: { type: 'string' } } });
      const [cmd, ...args] = split < 0 ? [] : rest.slice(split + 1);
      if (!cmd) throw new Error('usage: foldlens exec [--timeout S] -- CMD [ARGS...]');
      const seconds = values.timeout === undefined ? 600 : Number(values.timeout);
      if (!(seconds > 0 && seconds <= 86_400)) throw new Error('--timeout must be between 1 and 86400 seconds');
      const r = await execFolded({ cmd, args, cwd: process.cwd(), timeoutMs: seconds * 1000, cfg: config, store, recall: recallHint(projectDir, process.cwd()) });
      print(r.text);
      return r.code;
    }
    case 'checkpoint': {
      const { values } = parseArgs({ args: rest, options: { note: { type: 'string' } } });
      if (values.note) {
        store.addNote(values.note);
        print('saved; it will be restored after compaction');
      } else {
        const session = store.sessions()[0]?.id;
        print(session ? checkpointFor(store, session, findTranscript(projectDir) ?? undefined, 'foldlens read ID') : 'no session recorded yet');
      }
      return 0;
    }
    case 'version':
    case '--version':
    case '-v':
      print(VERSION);
      return 0;
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      print(HELP);
      return 0;
    default:
      process.stderr.write(`unknown command "${command.slice(0, 40)}"\n\n${HELP}`);
      return 1;
  }
}

const argv = process.argv.slice(2);
if (argv[0] === 'hook') runHook();
else if (argv[0] === 'mcp') serveMcp();
else {
  main(argv).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`foldlens: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
