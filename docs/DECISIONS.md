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

## Checkpoint

`PreCompact` cannot add context, so it writes the checkpoint and `SessionStart` with source `compact` returns it. On `startup` and `resume` nothing is injected. User constraints are found by keywords (English and Russian) and quoted verbatim; unusual phrasing can be missed, which is what `fl_checkpoint` notes are for.

## X-Ray

- **Impact = tokens × later turns that carried them**, ending at the next compaction. Burn in input-token equivalents is one cache write (1.25×) plus one cache read (0.05×) per later turn.
- **How subscription limits weigh cached tokens is not published.** The ranking uses API price ratios as a proxy, and dollar figures are reference only.
- **4 bytes per token**, applied to both sides of every comparison. Dense numbers tokenise worse than that, so assets are probably under-counted. API totals come from the transcript itself.
- Two categories were added to the original six: `session_baseline`, because the system prompt and tool schemas are often the largest single item, and `other_tools`.
- A journal has no API usage, so one tool call stands in for one turn.

## Security

- `fl_exec` starts programs without a shell, but it still starts programs. It goes through Claude Code's permission prompt for that tool, and `Bash(...)` deny rules do not apply to it. Do not allow it blanket-wide if you rely on such rules.
- Redaction is pattern based. It catches common formats, not every possible secret. The archive is created with owner-only permissions.
- `foldlens.config.json` in a repo is untrusted: only known numeric keys within safe ranges are read.

## Known limits

- Cloud sessions load repo hooks only when the session has a single repository.
- The cloud archive lives on the session's VM and is lost when that VM is reclaimed.
- Windows is untested in CI.
- Benchmark retry figures are a model with stated assumptions. No live A/B test against the real API has been run.
