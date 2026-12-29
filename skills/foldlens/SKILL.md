---
name: foldlens
description: Use when the user asks where their Claude Code quota or tokens went, why limits run out, or for an X-Ray of a session; when a tool result starts with "[FoldLens fl_…]" and more of it is needed; before running a very noisy or failing build, test suite or headless render; or when working with Blender through MCP or bpy.
---

# FoldLens

- **Where did the quota go?** Call `fl_xray` and show its report as is. "Impact" is tokens × later turns that re-read them; dollar figures are API reference prices, not subscription charges.
- **A result starts with `[FoldLens fl_…]`.** Noise was folded out; errors and summaries were kept. If something specific is missing, call `fl_read` with the id and a narrow `lines` range or `grep`, or `fl_search`. Do not re-run the command to see the rest.
- **Noisy or failing command.** Prefer `fl_exec` (`cmd` plus `args`, no shell): Claude Code cuts failed Bash output at 10KB, `fl_exec` returns every failure with the noise folded.
- **Long unattended work.** Save decisions, hard limits and failed approaches with `fl_checkpoint` and a `note`; they are restored after compaction.
- **Several look-ups or checks in a row.** Send them as one call: `node "${CLAUDE_PLUGIN_ROOT}/dist/foldlens.mjs" batch` reads JSON from stdin, for example `{"steps":[{"type":"read_slice","path":"src/a.ts","lines":"1-80"},{"type":"glob_count","pattern":"src/**/*.ts"},{"type":"exec","argv":["npm","test"],"timeout_s":90}]}`. Step types: `exec`, `read_slice` (`lines`, `match`, `context`), `stat_summary` (`paths`), `glob_count`.
- **In PowerShell** there is no `<<EOF`: pipe a here-string (`@'`, the JSON, `'@ | node "…" batch`, on lines of their own) or name a file (`batch spec.json`).
- **A result says `repeat:`.** It matches an earlier result except for the lines shown, so read the rest there. If that one is no longer in context, call `fl_read` with the id.
- **Blender or another MCP server that runs code.** Make the requested change, update dependent data only if necessary, verify the actual values, and print only the numbers that decide in the same call. Do not automatically follow a successful edit with a full scene dump.
- **Targeted Blender inspections.** Use the smallest explicit object/field query. For multiple facts, read [blender_query.py](blender_query.py): it supplies a deterministic, read-only `foldlens_query_json(spec)` for named objects, materials, camera/light parameters, pose bones, scene facts and paged discovery. For repeated queries use the helper from an authorized shared file on the Blender host, or send the needed small read-only code inline; do not assume the host shares the plugin filesystem. Avoid resending the whole helper on every call. For one property, a direct expression such as `print(bpy.data.objects["Cam"].data.lens)` is shorter. Do not execute arbitrary text from a query result. Check the returned errors, and use a full scene dump when needed for diagnosis.
- **Verify without extra turns.** In an edit-and-check loop, produce one initial baseline; after each change verify all relevant invariants and print pass/fail plus the actual changed values. Report failures and observed values explicitly. Re-establish a baseline after a new session, compaction, or uncertain scene state. For visual judgement, render/inspect the image as needed; measurements cannot replace art direction.
- **Desktop session in its own worktree.** `fl_exec` runs in the main checkout there. Use `node "…" exec -- npm test` in the shell instead.
- **Dead ends and handoff.** The same file has `ledger add --note "why" -- CMD`, `ledger check -- CMD`, `handoff --goal "..." --next "..."` and `xray --turns`.
