---
name: foldlens
description: Use when the user asks where their Claude Code quota or tokens went, why limits run out, or for an X-Ray of a session; when a tool result starts with "[FoldLens fl_…]" and more of it is needed; or before running a very noisy or failing build, test suite or headless render.
---

# FoldLens

- **Where did the quota go?** Call `fl_xray` and show its report as is. "Impact" is tokens × later turns that re-read them; dollar figures are API reference prices, not subscription charges.
- **A result starts with `[FoldLens fl_…]`.** Noise was folded out; errors and summaries were kept. If something specific is missing, call `fl_read` with the id and a narrow `lines` range or `grep`, or `fl_search`. Do not re-run the command to see the rest.
- **Noisy or failing command.** Prefer `fl_exec` (`cmd` plus `args`, no shell): Claude Code cuts failed Bash output at 10KB, `fl_exec` returns every failure with the noise folded.
- **Long unattended work.** Save decisions, hard limits and failed approaches with `fl_checkpoint` and a `note`; they are restored after compaction.
