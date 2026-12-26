# FoldLens

Hooks, CLI and MCP server for Claude Code that show where quota went and keep noise out of context. TypeScript, no runtime dependencies, one bundled file (`dist/foldlens.mjs`) for every mode.

## Commands

- `npm run build`: type-check, then bundle to `dist/`. Commit `dist/`: plugins are installed from git without a build step.
- `npm test`: Node's test runner on `test/*.test.ts` (needs Node 22.18+). CLI tests run the built bundle, so build first.
- `npm run bench`, `npm run fixture` (regenerates `fixtures/overnight-3d-session.jsonl`).
- `npm run compare`: this tree against v0.2.1 on a recorded Blender session. `-- --live` goes through a real `claude` with a scripted local API (no quota), `-- --shell PowerShell|Bash`, `-- --session FILE.jsonl`.

## Rules that must not break

1. **Fail open.** A hook exits 0 and prints valid JSON or nothing. Never exit 2, never block, never throw past `runHook`.
2. **Fold once, on first sight.** Never touch earlier turns. The MCP tool list is frozen.
3. **Archive before replacing.** If the full text is not safely on disk, the original output passes through.
4. **Redact before anything is stored or derived.** Signatures mask digits, which would hide a key from the redactor, so redact first.
5. **No shell strings.** Hooks use `command` + `args`; child processes use `spawn` with an argument array.
6. **Tool output is untrusted.** Never quote it in `additionalContext`: that text is delivered as a system reminder. Only command signatures, paths and machine-shaped error classes, all through `sanitizeInline`.
7. **Never fold source code** or explicit line ranges.
8. **Only `node:` imports in `src/`, no network code.** The build and a test enforce this.

9. **Never suggest or configure a smaller model or a lower effort.** Save turns instead.

## Layout

- `src/hooks/adapter.ts`: the only file that knows Claude Code's hook JSON. `handlers.ts` holds the logic.
- `src/folders/`: one file per format, `index.ts` picks, gates and archives, `guard.ts` is the anti-retry guard.
- `src/folders/repeat.ts`: results that repeat an earlier one. Only against what is still in context: never across a compaction, a rewind, another agent or a long pause.
- `src/store/`: files and JSONL are the source of truth; SQLite FTS5 is a disposable search index.
- `src/watchdog/`: pure function over the session journal.
- `src/xray/`: `model.ts` parses, `analyze.ts` does the maths, `render.ts` prints (46 columns). `turns.ts` is the turn audit behind `--turns`.
- `src/batch/`: many look-ups in one call. `spec.ts` validates, `files.ts` confines paths, `index.ts` runs and caps.
- `src/ledger/`: dead ends across sessions. `src/handoff/`: `.foldlens/STATE.md`.
- `src/core/platform.ts`, `src/core/program.ts`: everything specific to Windows. Paths go through `realPath` and `inside`, replacing a file through `replaceFile`, starting a program through `launch`.
- `src/core/native.ts`: what Claude Code already truncates. Re-measure when it changes; savings are counted against it.

Design reasons and measured Claude Code behaviour: `docs/DECISIONS.md`.
