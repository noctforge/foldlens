# FoldLens

**See where your Claude Code quota went, and keep it from going there again.**

For Pro and Max users who hit the 5-hour or weekly limit, on a laptop and in overnight cloud sessions started from a phone. Local and deterministic: no LLM calls, no telemetry, no runtime dependencies.

## The problem

Every turn re-reads the whole context. In a 100-turn session, a 50KB mesh dump at turn 5 is re-read on 95 later turns; the same dump at turn 90, on ten. Add a retry loop at 3 a.m. and the limit is gone by breakfast.

FoldLens does three things about it:

1. **X-Ray** reads the session transcript and shows what burned the quota.
2. **Hooks** fold noisy output once, before Claude first sees it, keep the full text for recall, and speak up when a session goes in circles.
3. **Turn compression** puts many look-ups into one turn and remembers dead ends, for sessions that stay on Opus 5.6 at effort `high`.

## X-Ray

```
$ foldlens xray fixtures/overnight-3d-session.jsonl

FoldLens X-Ray
9h04m | 113 turns | 112 tool calls
1 compactions | 0 subagents
re-read from cache: 7.7M tokens
written: 98k | output: 48k
API-equivalent: $2.99 (reference only)

WHERE IT WENT
Claude output   ███████               36%
Fixed overhead  ██████                31%
Repeat reads    ███                   14%
3D/JSON assets  ██                    12%
File reads      █                      5%
Shell output    █                     <1%

TOP BURNERS (size, turns held)
1. /workspace/public/models/hero.gltf
   6% | 44.4KB | ~47 turns | impact 535k
2. again: /workspace/src/scene/index.ts
   5% | 45.1KB in 5× | ~40 turns | impact 457k
3. again: curl -s localhost:#/api/jobs
   5% | 41.5KB in 3× | ~38 turns | impact 407k
4. cat public/models/hero.obj
   4% | 28.3KB | ~48 turns | impact 347k
5. /workspace/src/scene/index.ts
   3% | 18.0KB in 2× | ~55 turns | impact 252k
6. curl -s localhost:#/api/jobs
   2% | 13.8KB | ~59 turns | impact 209k

LOOPS
+0h21  6× same output, turns 6-35
       npm test
       repeat turns: 4% of all usage
+0h23  4× same output, turns 7-32
       /workspace/config/scene.json
       repeat turns: 2% of all usage
+1h56  14× same error, turns 38-51
       node scripts/render.mjs --frame #
       repeat turns: 12% of all usage
+2h38  6× same output, turns 53-87
       /workspace/src/scene/index.ts
       repeat turns: 4% of all usage
+2h41  4× same output, turns 54-85
       curl -s localhost:#/api/jobs
       repeat turns: 2% of all usage
+4h45  9× same output, turns 92-100
       npm run build
       repeat turns: 7% of all usage

FIX FIRST
1. Trim the fixed overhead: 31k tokens were
   loaded before any work and re-read every
   turn (31%). Disconnect unused MCP servers
   and shorten CLAUDE.md.
2. Stop re-reading unchanged files:
   "/workspace/src/scene/index.ts" came back 6
   times. Read line ranges instead.
3. Break the retry loop: "node
   scripts/render.mjs --frame #" failed the
   same way 14 times (turns 38-51, about 12%
   of all usage). Put a stop rule in the
   prompt: after 2 identical failures, change
   approach.
```

This is the bundled synthetic nine-hour 3D session. Run `foldlens xray` in a project for your own latest one, or add `--md` or `--json`.

## Quick start

### On your computer (plugin)

```
/plugin install foldlens --marketplace noctforge/foldlens
```

On older versions: `/plugin marketplace add noctforge/foldlens`, then `/plugin install foldlens@foldlens`. Afterwards just ask "where did my quota go?".

### In cloud sessions (drop-in)

Cloud sessions ignore plugins installed on your computer and only load what is committed to the repo. In the repo you work on:

```bash
npx --yes github:noctforge/foldlens init-cloud --claude-md
git add .claude .gitignore CLAUDE.md && git commit -m "Add FoldLens hooks" && git push
```

This adds one self-contained file and merges the hook entries into `.claude/settings.json`; your own settings and hooks stay. The optional `--claude-md` also adds a short note to `CLAUDE.md`, so that Claude runs heavy commands (tests, renders, builds) through `foldlens.mjs exec --` on its own. Add `--dry-run` to look first. From a phone, ask Claude in a cloud session on that repo to run these commands; sessions started after the merge pick the hooks up.

### On Windows 11 (PowerShell)

Works in Claude Code Desktop and in the terminal, with the PowerShell tool and with Git Bash. Needs Node 20 or newer, on the user or system `PATH`, and Git for Windows. In Desktop, add the plugin through its plugin browser or with the commands above; the drop-in with:

```powershell
npx.cmd --yes github:noctforge/foldlens init-cloud --claude-md
git add .claude .gitignore CLAUDE.md
git commit -m "Add FoldLens hooks"
git push
```

Check it, then see where the quota went:

```powershell
node .claude/hooks/foldlens/foldlens.mjs doctor
node .claude/hooks/foldlens/foldlens.mjs xray
```

If the drop-in is from v0.2.1 or earlier, run `init-cloud` again: older hooks do not see the PowerShell tool.

The committed files are the same on every system, so one repo works on Windows and in Linux cloud sessions.

In the morning, ask in the same cloud session: *run `node .claude/hooks/foldlens/foldlens.mjs xray`*.

## Turn Compression for Opus 5.6 `high`

At effort `high`, shrinking tool output is not enough. By public API prices, one output or thinking token weighs as much as 100 tokens re-read from cache, and every extra turn pays for both. So v0.2 saves turns and leaves model and effort alone: nothing here lowers or configures either.

```bash
npx --yes github:noctforge/foldlens init-cloud --claude-md --high-mode --probe
```

- **`--high-mode`** adds a short block to `CLAUDE.md`: batch first, write a numeric verifier before iterating, check dead ends, hand off cleanly, no redundant re-runs.
- **`--probe`** adds `.claude/agents/fl-probe.md`, a subagent for one huge inspection in a clean window. It inherits your model and your session's effort, and starts without `CLAUDE.md` (Claude Code 2.1.271 or later).

**One batch instead of 10-15 turns.** `F` stands for `.claude/hooks/foldlens/foldlens.mjs`:

```bash
node $F batch <<'EOF'
{"steps":[
  {"type":"read_slice","path":"src/scene.ts","lines":"1-80"},
  {"type":"read_slice","path":"src/shader.ts","match":"uniform|ior","context":2},
  {"type":"stat_summary","paths":["public/hero.gltf","dist/app.js"]},
  {"type":"glob_count","pattern":"src/**/*.ts"},
  {"type":"exec","argv":["npm","test"],"timeout_s":90}
]}
EOF
```

The answer is one text of at most 12KB (`max_bytes`, up to 28000), with `fl_` ids for whatever was cut. A step that fails reports its error in place and the rest still run. File steps cannot leave the project. Programs start without a shell, one minute each by default.

**Dead ends and handoff**

```bash
node $F ledger add --note "iorLevel is never set, the uniform is called ior" -- node render.mjs
node $F ledger check -- node render.mjs
node $F handoff --goal "Hero scene" --verified "camera path" --next "rename the uniform"
```

- The hooks record a command by themselves once it has failed the same way three times. If it fails that way again, even in a later session, Claude is told at once, with the count and your note.
- `handoff` writes `.foldlens/STATE.md` (2KB at most): goal, what works, dead ends, active files, next step, archive ids. Start a fresh window with "Read .foldlens/STATE.md and continue". Git ignores the file, so for a new cloud session commit it with `git add -f`.

**Which turns were wasted?** `xray --turns` weighs output and thinking (100x), cache writes (25x or 40x), fresh input (20x) and cache reads (1x), then lists chains of single look-ups, repeated dead ends, lost caches and turns above 200k of context.

| 12 look-ups (`npm run bench`) | Turns | Output and thinking | Context re-read | Results written | Total |
|---|---:|---:|---:|---:|---:|
| One per turn | 12 | 618k | 734k | 89k | 1.4M |
| One batch | 1 | 68k | 60k | 85k | 213k |

**Read these numbers as a proxy.** The weights are API price ratios; how a subscription counts usage is not published. The table is a model of the best case (500 output tokens per turn, 60k of context, no look-up depending on another, none already made in parallel). Real savings depend on your workflow, and on Claude following the rules in `CLAUDE.md`. No live A/B test has been run.

## What the hooks do

| Output | What Claude gets |
|---|---|
| Test runs (pytest, jest, vitest, mocha, rspec, go, cargo) | every failure, assertion, diff and the summary |
| Builds, linters, Blender/WebGL render logs | errors, distinct warnings, your stack frames, last progress |
| Server logs | errors with line numbers, message templates with counts |
| `.obj`, `.stl`, `.ply`, `.svg`, `.gltf` | counts, bounds, names, anomalies, a short sample |
| Large JSON | full schema, first 3 and last item, anomalies |
| Giant diffs | file stats and the main hunks |
| Anything else | head, error-like lines, tail |
| A result that repeats an earlier one | a pointer, or only the changed lines |
| Answers of blender-mcp and similar servers | the same text without its JSON wrapper |

- **Cache-safe.** A result is folded once, on first sight. Earlier turns are never changed and the tool list is fixed.
- **Repeats only against what Claude still has.** Never across a compaction, a rewind, a long pause or another agent. Changed lines are always shown whole.
- **Nothing is lost.** The full text, with secrets redacted, stays on your disk and Claude can read or search it by id.
- **Leaves the rest alone.** Source code and explicit line ranges are never touched. First-time outputs under 4KB, MCP answers and JSON dumps under 16KB that no format above fits, and anything that does not shrink by a third pass through.
- **Backs off.** If Claude keeps asking for the full text of a command, that command is no longer folded.
- **Breaks loops gently.** The same error three times brings one short note, then silence for a while. Nothing is ever blocked.
- **Survives compaction.** Your constraints, failed approaches, edited files and archive ids come back in a note under 2KB.
- **Fails open.** On any error the original output goes through.

## Benchmark

`npm run bench`, offline and deterministic. "Alone" is what Claude Code already does by itself, which includes its own truncation, so these figures are lower than a comparison with raw size would give.

**What reaches the context**

| Scenario | Raw | Claude Code alone | With FoldLens | Change | Problem visible: alone / FoldLens |
|---|---:|---:|---:|---:|---|
| 600 tests, 1 failure (fl_exec) | 37.6KB | 9.8KB | 769B | -92% | yes / yes |
| Blender render, 3,400 lines, 2 errors (hook) | 425.6KB | 2.2KB | 988B | -57% | **no** / yes |
| OBJ mesh, `cat` (hook) | 28.3KB | 28.3KB | 639B | -98% | yes / yes |
| glTF scene, Read (hook) | 44.4KB | 44.4KB | 996B | -98% | yes / yes |
| 800-item JSON, MCP tool (hook) | 42.7KB | 42.7KB | 673B | -98% | yes / yes |
| Control: 2KB output (hook) | 2.0KB | 2.0KB | 2.0KB | 0% | n/a (untouched) |

**Burn over 60 later turns, in input-token equivalents**

| Scenario | Size only: alone | FoldLens | Retries: alone | FoldLens | Total change |
|---|---:|---:|---:|---:|---:|
| 600 tests, 1 failure | 11k | 811 | 0 | 1.3k | -80% |
| Blender render, 3,400 lines, 2 errors | 2.4k | 1.0k | 6.7k | 1.3k | -74% |
| OBJ mesh, `cat` | 30k | 672 | 0 | 1.3k | -93% |
| glTF scene, Read | 48k | 1.0k | 0 | 1.3k | -95% |
| 800-item JSON, MCP tool | 46k | 710 | 0 | 1.3k | -96% |
| Control: 2KB output | 2.2k | 2.2k | 0 | 0 | 0% |
| **Total** | 139k | 6.4k | 6.7k | 6.7k | **-91%** |

**-91% applies to these noisy tool outputs only, not to your whole subscription.**
Your replies, Claude's own output and the fixed system prompt cost the same as before, so the total saving is smaller.

- The size columns are arithmetic on real folds. The retry columns are a **model**: one extra turn if the problem is not visible, and one after 20% of folds.
- These are worst-case noisy outputs. A session that is mostly edits and conversation will save far less; run X-Ray to see your own mix.
- **Loop breaker:** ten identical failing calls bring exactly one note, at the third.
- Subscription limits are measured in 5-hour and weekly windows, and how they weigh cached tokens is not public. Compounded tokens and wasted turns are the best available proxy; dollar amounts in the tool are API reference prices.

**A long Blender session, measured** (`npm run compare -- --live --shell PowerShell`). A real Claude Code 2.1.358 with a scripted local API runs 31 tool calls. The answers were recorded from Blender 5.3.1 and blender-mcp 2.0.0; which calls are made was chosen by us.

| | Tool results in context | Change | New or changed lines Claude can read | Tool calls |
|---|---:|---:|---:|---:|
| Claude Code alone | 102.9 kB | | 100% | 31 |
| FoldLens 0.2.1, PowerShell | 65.2 kB | -37% | 27% | 31 |
| FoldLens 0.2.1, Bash | 47.6 kB | -54% | 20% | 31 |
| **FoldLens 0.3.0, either shell** | **50.5 kB** | **-51%** | **100%** | 31 |

**Further optimization (same fixture)** (`npm run compare -- --shell PowerShell` and `--shell Bash`, same unchanged recorded fixture): 102,926 B without FoldLens, 50,801 B at the original v0.3.0 head, and **19,452 B in the optimized tree (81.1% saving)**, with 100% of new or changed lines readable by the existing benchmark. A live check with Claude Code 2.1.358 and Bash, using `npm run compare -- --ref 2655cc5 --live --shell Bash`, measured **50,485 B → 19,136 B** (81.4% below Claude Code alone), at 100% on the same readability metric. This is a measurement of tool-output bytes, not model tokens or subscription savings. The optimized hook can choose a closer visible base, use bounded dependency-checked deltas, send only inserted/replacement lines in compact patches, and strip insignificant JSON indentation without removing any values. Windows-native and free-running agent behavior have not been measured by this replay.

**Second optimization:** exact pointers for short structured MCP repeats and more compact cross-tool patches reduce the same fixture to **18,414 B (82.1%)** in the live Bash test, and 18,730 B (81.8%) in hook replay. New/changed line readability remains 100%. Run `node scripts/compare-floor.mjs`: the 194 distinct normalized nonempty lines alone require 8,983 B even with no delimiters or pointers. The 99% target allows only 1,029 B, so it is incompatible with the unchanged 100% literal line-readability metric. Achieving a higher percentage by hiding original lines would measure a different quality trade-off, not equivalent compression.

- The original live 0.3.0 Bash measurement sent slightly more than 0.2.1 because 0.2.1 cut dumps that Claude had asked for.
- This session repeats itself a lot. One without repeats gains nothing from this part: on a real coding session of 109 calls, 0.2.1 and 0.3.0 both saved 5%.
- The number of calls is fixed by the script, so the test says nothing about how many calls Claude would save.
- It was run on Linux, with PowerShell 7.5.4. Claude Code Desktop on Windows has not been measured.

Folding takes a few milliseconds on typical output; the hook adds about 50ms per tool call, nearly all of it Node starting up.

### Blender: avoid the dump in the first place

For direct Blender work, do not use compression as a reason to dump everything. Query the named objects and fields you need, combine an edit with its verifier, and report observed values and all failed checks. Ordinary one-property queries can be a single line of bpy. For larger targeted read-only requests, the optional [Blender query helper](skills/foldlens/blender_query.py) supports paged object discovery, selected transforms/mesh counts/props, current-frame pose bones, scene facts and unlinked Principled material inputs. Missing or incompatible names/fields are explicit errors, not missing data.

The installed plugin includes the Python helper; the standalone bundle prints the identical source with:

```bash
node .claude/hooks/foldlens/foldlens.mjs blender-query
```

This command does not run Blender. Use the helper on the authorized Blender host (via the existing MCP code tool or a shared file). For a simple query, send only the few bpy lines rather than transmitting the entire helper every time. Example after loading the helper in Blender:

```python
print(foldlens_query_json({
    "scene": ["frame", "camera"],
    "objects": {"items": {"Cam": ["camera_lens"], "Hull": ["dimensions", "vertices"]}},
    "materials": {"names": ["HullPaint"], "fields": ["roughness"]}
}))
```

**Separate headless Blender workflow measurement** (`npm run test:blender`, Blender must be installed and on PATH): real Blender 4.3.2, seven edits to the same scripted scene, ten invariants verified after every edit. Original full report + inspect outputs: 59,302 B. Targeted queries with all selected values: 5,654 B (90.47% less). One initial baseline followed by verified change reports: 748 B (98.74% less); the test reconstructs every decision-relevant value from those reports and independently checks that queries do not mutate the scene. This last profile returns fewer, goal-specific facts than the broad reports; it is **not** 98.74% on the original 31-call benchmark, nor proof of model-token or subscription savings. The test counts Python report payloads, not the MCP transport or model input. Fourteen broad report/inspect calls could be replaced by seven edit-and-verify calls; actual agent choices are not measured.

The original 31-call fixture remains unchanged. With the strengthened repeat guards and strict structured-data time comparisons, a live Bash run retains 100% of new/changed lines at 18,372 B (82.15% below 102,926 B).

## Commands

| | |
|---|---|
| `foldlens xray [path]` | quota report; `--turns`, `--json`, `--md`, `--sample` |
| `foldlens batch [FILE]` | many look-ups and checks in one call, JSON from a file or stdin; `--root` |
| `foldlens ledger add\|list\|check` | approaches that failed and must not be repeated |
| `foldlens handoff` | write `.foldlens/STATE.md`; `--goal`, `--verified`, `--next`, `--new` |
| `foldlens init-cloud` | add the hooks to this repo; `--claude-md`, `--high-mode`, `--probe`, `--dry-run` |
| `foldlens doctor` | check Node, search, latency, config |
| `foldlens blender-query` | print the read-only Blender Python query helper |
| `foldlens exec -- npm test` | run a command and fold its output, failures included |
| `foldlens read ID`, `foldlens search TEXT` | recall archived output |
| `foldlens purge` | delete this project's archive; `--older-than 7`, `--dry-run` |

The plugin also has five small MCP tools: `fl_exec`, `fl_search`, `fl_read`, `fl_checkpoint`, `fl_xray`.

Settings are optional: put a `foldlens.config.json` in the project root, for example `{"thresholdBytes": 8192, "contextAlertTokens": 150000}`. All keys are in [`src/core/config.ts`](src/core/config.ts).

## Good to know

- Claude Code does not let hooks replace the output of **failed** commands. Use `fl_exec` or `foldlens exec --` for noisy failing builds; FoldLens suggests it once.
- Cloud sessions load repo hooks only when they work on a single repository, and the archive disappears with the session's machine.
- `batch`, like `exec`, starts the programs you name, and `Read(...)` or `Bash(...)` deny rules do not look inside it. Keep its permission prompt if you rely on such rules.
- On Windows, `exec`, `batch` and `fl_exec` start `npm`, `npx` and other `.cmd` files too, but refuse arguments with characters that `cmd.exe` would interpret, such as `&`, `%` or `^`.
- Redaction covers common secret formats, not every possible one.

Why things are the way they are: [docs/DECISIONS.md](docs/DECISIONS.md).

## Development

```bash
npm ci && npm run build && npm test && npm run bench
```

Using the tool needs Node 20 or newer; developing it needs 22.18 or newer. MIT licensed.
