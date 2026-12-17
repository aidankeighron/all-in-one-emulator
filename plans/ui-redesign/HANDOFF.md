# HANDOFF: UI redesign build

Read `README.md` first (audit, decisions, open questions). Answer the open questions before step 3.
Each step: do it, run the listed check, tick the box, commit on the branch. [opus] items go to an Opus subagent.

## Do not break (permanent)
- Physical keyboard typing always reaches any on-screen keyboard; Enter = A, Esc = B, arrows = D-pad everywhere.
- Every action has a mouse path; hover = focus, click = A; hint text that names an action is a button.
- Pad behaviour, sounds and timings that exist today, unless a spec changes them.
- `state.json` stays backward compatible (additive fields only); sync via `changed()`.

## What not to touch
- Emulator launching, controller daemon, input config writing (`ui/server.js` launch code, `ui/lib/inputconfig*`,
  `ui/lib/daemon-*`), saves, devices pairing crypto, keys vault. Only the call sites named in the specs.
- No Nintendo/Sony/Microsoft assets (fonts, images, sounds) in the repo. Specs/measurements only.

## Checklist
1. [ ] **Mouse parity** — `specs/S-mouse-parity.md` [sonnet]. Verify: mouse-only "Use this folder" in a plain browser
   window; every hint in the audit table clickable; screenshots unchanged; `npm test`.
2. [ ] **Tokens + components into the app** — `specs/S-settings-redesign.md` steps 1–2 [sonnet]. Verify: app looks the
   same apart from font; one `--wii-blue-deep`.
3. [ ] **Settings rail + rows** — `S-settings-redesign.md` steps 3–4, 6–7 [sonnet]; Mappings pane step 5 [opus].
   Verify: acceptance checks in the spec; screenshots 1280/1920.
4. [ ] **Import simplify** — `specs/S-import-simplify.md` [sonnet], safety review step 5 [opus].
   Verify: `node --test test/importer-*.test.js` + new autocommit test; manual add-folder flow.
5. [ ] **Recents data** — `specs/S-recents.md` [sonnet]. Verify: `node --test test/itemstate.test.js test/recents.test.js`.
6. [ ] **Auto-Done** — `specs/S-auto-done.md` [sonnet], sync review step 5 [opus].
   Verify: `node --test test/watchstate.test.js test/server-media.test.js`.
7. [ ] **Watchlist flow** (marks on tiles, Mark… sheet, start-sheet only when needed) — `specs/S-watchlist-flow.md`
   [sonnet]. Verify: its acceptance checks.
8. [ ] **Home direction** chosen by the owner (README Q1): port the chosen mockup's home onto the real data
   (`ui/index.html` grid + `ui/assets/nav.js`), density setting, letter jump, search [sonnet; focus model review
   [opus]]. Verify: the mockup's controller map works with pad, keyboard and mouse; screenshots.
9. [ ] Final screenshots of the real app at 1280×720 and 1920×1080 next to the mockup screenshots.

## How to view and re-shoot the mockups
Open `plans/ui-redesign/mockups/index.html` in a browser (file:// works). Keys: arrows, Enter = A, Esc = B, x, y,
q/e = LB/RB, 1/2 = LT/RT, Tab = View, s = Menu; gamepad works; `?rationale` opens the rationale panel.
Screenshots: `node plans/ui-redesign/screenshots/shoot.js [name-filter]` from the repo root (Playwright already in
node_modules).

## Status
Plan, research, design system, 7 mockups, 6 specs and screenshots done (this commit). Build not started.
Unverified: mockup density with real box art/posters; M PLUS 1p licence file and size; whether `addedAt` exists for
media items (needed for the "Added" sort).
