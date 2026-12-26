# Decisions

Short record of what was chosen and what it costs. "Measured" means observed with Claude Code 2.1.358 talking to a loopback mock API that recorded every request, so no quota was used.

## Native behaviour (measured)

| Case | What Claude sees without FoldLens | Can a hook replace it? |
|---|---|---|
| Bash, exit 0, up to 30,000 characters | everything | yes, `updatedToolOutput` with the same object shape |
| Bash, exit 0, larger | file path plus a 2KB preview | yes, if `persistedOutputPath` is left out of the replacement |
| Bash, non-zero exit | first and last 5,000 characters | **no**: `PostToolUseFailure` only accepts `additionalContext` |
| Read of `.gltf`, `.svg`, `.json`, logs | the whole range | yes |
| Read of `.obj` | refused as binary | not needed |
| MCP text result, up to about 50,000 characters | everything | yes, as text blocks |
| MCP text result, larger | file path plus a 2KB preview | yes |

Consequences:

- **Savings are counted against this, not against raw size.** A 426KB log never reached the context to begin with; claiming 99% on it would be false. The gain there is that the buried errors become visible.
- **Failing builds and tests need `fl_exec`** (or `foldlens exec --` in the cloud), because hooks cannot replace failed output. The first time Claude Code cuts a failed output, one hint says so.
- For spilled outputs a fold is used only if it is no larger than the native preview, or if it surfaces an error within 6KB.

## Architecture

- **One bundle, zero runtime dependencies.** CLI, hook, MCP server and cloud drop-in are the same file. The MCP server is about 100 lines of JSON-RPC instead of an SDK. Cost: we track protocol versions ourselves.
- **`dist/` is committed.** Plugins and the drop-in are installed without a build. CI fails if it is stale.
- **Files are the source of truth, SQLite is only an index.** Hooks append JSONL and create content-addressed files; parallel hook processes need no locks and cannot corrupt a database. FTS5 is filled on the first search and can be deleted at any time. Without SQLite, the same chunks are ranked with BM25 in JavaScript. Cost: the first search after many folds is slower.
- **Payloads are single files, chunked by 40 lines at search time**, rather than chunked on disk. Simpler, and inputs are capped at 8MB.
- **"Verbatim" means verbatim after redaction and before folding.** The id is the SHA-256 of the stored bytes. Claude also sees the redacted text in a fold, so archive and view always agree.
- **Store location.** `~/.foldlens/projects/<name>-<hash>/` locally, `.foldlens/` in the repo for cloud or drop-in use. The folder carries its own `.gitignore`.
- **If both the plugin and a drop-in are present, the drop-in wins** and the plugin's hook exits. Otherwise every output would be processed twice.

## Folding

- **Drop what is known to be noise; keep what is unknown.** Test runners drop only lines that say "passed". Same compiler error in many files: twelve examples, then every remaining location.
- **Never folded:** source files, explicit `offset`/`limit` reads, and `grep`/`head`/`sed` selections unless the content is clearly a test run, asset or log. JSON files read with Read need 16KB, SVG 8KB, since the agent may be about to edit them.
- **Gate:** at least 4096 bytes in, at most 65% of the native size out.
- **Anti-retry guard:** over the last 20 folds of a signature (minimum 3), an expand rate above 35% raises the threshold four times, above 60% stops folding it. Reading one archive in several pages counts once.

## Watchdog

- **State comes from the journal**, so there is no separate state file to race on.
- **Error hash:** timestamps, durations, addresses, temp paths and line positions are removed; plain counts stay. "5 failed" then "3 failed" is progress, not a loop.
- **Failures behind a pipe count.** `npm test | tail` exits 0, so success is also judged from the text.
- **Limits:** each cause at most once per 25 tool calls, 5 calls between any two, 12 per session.
- **Advice never quotes tool output.** `additionalContext` arrives as a system reminder, and promoting untrusted text there would be an injection path. Only a machine-shaped error class (`TypeError`, `TS2345`) is copied.
- **`PreToolUse` is supported but not registered.** It would add a process start to every call for a second reminder.

## Batch

- **CLI only, no MCP tool.** The tool list is frozen, and cloud sessions have no MCP server anyway.
- **Exit code 0 even if steps failed.** A non-zero exit would make Claude Code cut the text to 10KB. The first line names a failed step with its error hash, and the hook uses that for the watchdog and the ledger. It is believed only if the batch is the first program in the command.
- **File steps are confined by real path**, so neither `..` nor a symlink leaves the root. `--root` can widen it, on the command line only and never from the spec. There is no such limit for programs: `exec` can read whatever the user can. Refusing `bash -c` keeps commands visible; it is not a sandbox.
- **Patterns run under a V8 deadline** (`node:vm`, one second), because a pattern can backtrack for years.
- **Redaction covers the whole file before it is sliced.** Lines from the middle of a private key do not look like one.
- **File content is only cut at the end**, never in the middle. Program output may lose its middle, but not its error lines. If the archive cannot be written, nothing is cut.
- **110 seconds for a whole batch** unless the spec asks for more: Claude Code stops a Bash call after 120.

## Dead ends and handoff

- **One small file per command and error**, replaced atomically, instead of a journal: a loop of thousands of failures cannot push other entries out. Two hooks racing on one entry can lose one count.
- **Three identical failures make a dead end**, the same threshold as the watchdog. Red-green work with changing errors makes none. When the command succeeds, the entry is closed; a relapse reopens it with its history.
- **Known dead ends are reported at the first repeat**, under the usual cooldown and session cap.
- **Notes are the only free text in an advisory.** They come from `ledger add`, never from tool output, and are redacted, stripped of markup and cut to 200 characters.
- **"Calls 38-51" counts tool calls.** Hooks do not see turns.
- **`STATE.md` is a file, not an injection.** Nothing is added to a new session by itself. `PreCompact` refreshes the file only if it already exists.

## Windows

- **`.cmd` and `.bat` files start without `shell: true`.** Node refuses them on purpose, because `cmd.exe` parses their arguments again and no quoting is safe in every script. A shim from npm, pnpm or yarn is resolved to its script and `node` starts that, with any argument. Other batch files, `npm.cmd` included, run through `cmd.exe /d /s /v:off /c`, and an argument with one of `"%!^&|<>()` or a line break is refused. Cost: `npm install x@^1` needs another way.
- **Programs are looked up on `PATH` only.** Windows would try the project folder first, so a repository could bring its own `git.exe`.
- **A timeout ends the process tree with `taskkill /t`**, since Windows has no process groups. If something still holds the output open five seconds later, the answer goes out without it.
- **Paths are compared twice.** First by text, ignoring case, before any file is touched: opening `\\host\share` would already send a login there. Then by real path, exactly, because a folder can be case-sensitive. The real path comes from the native call, which restores case and expands `RUNNER~1`; a mapped or `subst` drive keeps its letter.
- **Creating a file with `wx` follows a dangling link on Windows** (seen in CI), so links are looked for explicitly first.
- **Replacing a file is retried for half a second**: virus scanners and parallel hooks keep files open.
- **The committed drop-in is the same on every system.** Hook paths use forward slashes. Existing files keep their line endings, and a CRLF checkout counts as unchanged. A `CLAUDE.md` or `.gitignore` in UTF-16 is refused, since adding UTF-8 text would destroy it.
- **The archive relies on the user profile's own permissions**; mode bits do nothing there.

## Opus 5.6 at effort high

- **`fl-probe` has no `effort` field.** The documented values are `low` to `max`; `inherit` is not one of them. Measured with 2.1.358: without the field, a subagent with `model: inherit` runs on the session's model at the session's effort. `CLAUDE_CODE_SUBAGENT_EFFORT` or `CLAUDE_CODE_SUBAGENT_MODEL` would change that.
- **`omitClaudeMd: true`** is documented from 2.1.271. This one is taken from the documentation, not measured.
- **No model or effort is written to settings**, in either direction.

## Checkpoint

`PreCompact` cannot add context, so it writes the checkpoint and `SessionStart` with source `compact` returns it. On `startup` and `resume` nothing is injected. User constraints are found by keywords (English and Russian) and quoted verbatim; unusual phrasing can be missed, which is what `fl_checkpoint` notes are for.

## X-Ray

- **The latest session is the newest transcript in which the model answered.** A window where only `/context` ran leaves a transcript too.
- **Impact = tokens × later turns that carried them**, ending at the next compaction. Burn in input-token equivalents is one cache write (1.25×) plus one cache read (0.05×) per later turn.
- **How subscription limits weigh cached tokens is not published.** The ranking uses API price ratios as a proxy, and dollar figures are reference only.
- **4 bytes per token**, applied to both sides of every comparison. Dense numbers tokenise worse than that, so assets are probably under-counted. API totals come from the transcript itself.
- Two categories were added to the original six: `session_baseline`, because the system prompt and tool schemas are often the largest single item, and `other_tools`.
- A journal has no API usage, so one tool call stands in for one turn.

### Turn audit (`xray --turns`)

- **Weights are fixed**: the public Opus 5.6 prices divided by its cache-read price ($20, $8, $5, $4 and $0.20 per MTok give 100, 40, 25, 20 and 1). Sessions on other models are weighed the same and say so.
- **A chain is five or more turns in a row that only look or check.** Parallel calls are one turn. Edits, prompts and compactions end a chain. The saving leaves out what a batch still has to write, but it assumes that no look-up depended on the one before, so it is an upper bound.
- **A cache bust** is a drop of more than half of the cached prefix and at least 10k tokens, without a compaction. 54 minutes stands for the end of the one-hour cache.
- **Context rot** compares cache reads above the threshold with a fresh window (first request plus 20k), less the cost of loading it. Quality loss in long contexts is not estimated.
- The sections overlap and must not be added up.

## Security

- `fl_exec` and `batch` start programs without a shell, but they still start programs. `fl_exec` goes through Claude Code's permission prompt for that tool, and `Bash(...)` deny rules do not apply to what either of them runs. `Read(...)` rules do not apply to the files a batch reads. Do not allow them blanket-wide if you rely on such rules.
- Redaction is pattern based. It catches common formats, not every possible secret. The archive is created with owner-only permissions (on Windows it inherits those of the user profile).
- `foldlens.config.json` in a repo is untrusted: only known numeric keys within safe ranges are read.

## Known limits

- Cloud sessions load repo hooks only when the session has a single repository.
- The cloud archive lives on the session's VM and is lost when that VM is reclaimed.
- The hook behaviour in the table at the top was measured on Linux. On Windows CI runs the hook process, not Claude Code itself.
- Claude Code's optional PowerShell tool is not hooked; its result format has not been measured. The Bash tool (Git Bash) is.
- Output is read as UTF-8. Old Windows console programs that print in another code page come out garbled.
- Benchmark retry figures are a model with stated assumptions. No live A/B test against the real API has been run.
