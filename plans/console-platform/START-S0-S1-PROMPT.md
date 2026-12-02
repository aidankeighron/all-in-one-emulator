# Prompt to start S0 and S1

Paste this into a fresh Sonnet session in this repo (branch `claude/charming-babbage-560sqm` or a branch off it).

---

I'm building a multi-system plan for this emulator menu. The plan is already written and committed under `plans/console-platform/`. Your job is Round 1, first part: **S0 (Library core)** and then **S1 (Categories and navigation)**.

1. Read `plans/console-platform/README.md` once (goal, decisions, risks). Then follow `plans/console-platform/HANDOFF.md` from "Step 0". Each spec is self-contained and describes the current behavior of the code it changes:
   - `plans/console-platform/S0-library-core.md`
   - `plans/console-platform/S1-categories-navigation.md`
2. Step 0: run `npm ci && npm test`, record the pass/fail counts in HANDOFF.md, and do not fix unrelated failures.
3. Do S0 in the spec's order (S0.1 to S0.8), then S1. Keep every existing test passing, and do not edit existing tests to make them pass unless the spec says so. Do not touch anything on HANDOFF's "Do not touch" list.
4. Tick each checkbox in HANDOFF.md as you finish and verify it, with one line for anything surprising. Commit once per system (`S0: ...`, `S1: ...`).
5. Steps marked [opus] go to an Opus subagent with the spec file, the step number, the files involved, what you tried, and the spec's acceptance checks as "done". Ask for a reply of about 12 lines and verify it before ticking. Run at most 2 subagents in parallel.
6. Ground rules: the project never ships or links to games, keys, firmware, or movies; never commit any of those. Where the spec turns out wrong about the code, fix the spec in the same commit and say so.
7. Stop after S1 is committed and report: test counts before and after, anything that deviated from the spec, and the manual checks I need to do by hand (controller navigation with real pads, especially a single sideways Joy-Con). Do not start S2.
