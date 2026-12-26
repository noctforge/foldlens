---
name: foldlens
description: Use when the user asks where their Claude Code quota or tokens went, why limits run out, or for an X-Ray of a session; when a tool result starts with "[FoldLens fl_…]" and more of it is needed; or before running a very noisy or failing build, test suite or headless render.
---

# FoldLens

- **Where did the quota go?** Call `fl_xray` and show its report as is. "Impact" is tokens × later turns that re-read them; dollar figures are API reference prices, not subscription charges.
- **A result starts with `[FoldLens fl_…]`.** Noise was folded out; errors and summaries were kept. If something specific is missing, call `fl_read` with the id and a narrow `lines` range or `grep`, or `fl_search`. Do not re-run the command to see the rest.
- **Noisy or failing command.** Prefer `fl_exec` (`cmd` plus `args`, no shell): Claude Code cuts failed Bash output at 10KB, `fl_exec` returns every failure with the noise folded.
- **Long unattended work.** Save decisions, hard limits and failed approaches with `fl_checkpoint` and a `note`; they are restored after compaction.
- **Several look-ups or checks in a row.** Send them as one call: `node "${CLAUDE_PLUGIN_ROOT}/dist/foldlens.mjs" batch` reads JSON from stdin, for example `{"steps":[{"type":"read_slice","path":"src/a.ts","lines":"1-80"},{"type":"glob_count","pattern":"src/**/*.ts"},{"type":"exec","argv":["npm","test"],"timeout_s":90}]}`. Step types: `exec`, `read_slice` (`lines`, `match`, `context`), `stat_summary` (`paths`), `glob_count`.
- **In PowerShell** there is no `<<EOF`: pipe a here-string (`@'`, the JSON, `'@ | node "…" batch`, on lines of their own) or name a file (`batch spec.json`).
- **A result says `repeat:`.** It matches an earlier result except for the lines shown, so read the rest there. If that one is no longer in context, call `fl_read` with the id.
- **Blender or another MCP server that runs code.** Make the change, check it and print the numbers that decide in the same call.
- **Desktop session in its own worktree.** `fl_exec` runs in the main checkout there. Use `node "…" exec -- npm test` in the shell instead.
- **Dead ends and handoff.** The same file has `ledger add --note "why" -- CMD`, `ledger check -- CMD`, `handoff --goal "..." --next "..."` and `xray --turns`.
