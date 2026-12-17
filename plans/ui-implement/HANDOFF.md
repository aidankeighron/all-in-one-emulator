# HANDOFF: build the v2 UI into the real app

Read `README.md` first (current state with file:line, decisions D1-D10, risks). Get the owner's answers to the
README open questions before P3 (Q2, Q6) and P4 (Q1, Q3, Q4); P1 and P2 need none. Branch:
`claude/funny-rubin-trmw2t` (or a new `ui-implement` branch from it). One commit per ticked item. [opus] items go to
an Opus subagent with the spec section, the files, and what "done" means. How to run and check: `VERIFY.md`.

## Do not break (permanent)
- Controller first, but every action has a mouse path (hover = focus, click = A) and a keyboard path
  (arrows, Enter = A, Esc = B, `[` `]` / PageUp/PageDown = LB/RB). Every hint item is a button that calls the same
  function the pad calls.
- Physical keyboard typing always reaches any on-screen keyboard (incl. Ctrl+V).
- The pause window (`/?pause=1`) keeps working: pause menu, Players, Mappings.
- Saved settings stay backward compatible: config/state fields are additive only.
- Light and dark themes both work for everything new.

## What not to touch
Emulator launching and the controller daemon (`ui/server.js` launch code, `ui/lib/inputconfig*`,
`ui/lib/daemon-*`), saves, devices pairing crypto, keys vault, the video player internals (`ui/assets/playerui.js`
except the calls named here), `ui/assets/keysui.js`, `devicesui.js`, `downloadsui.js`, `setupui.js`. No Nintendo
assets. Do not bundle web fonts (the mockup's Google Fonts link stays out of the app).

## Checklist
### P1 Games home — `P1-games-home.md`
- [ ] 1.1 [sonnet] `nav.js` `itemsForMode` + memory `mode`; tests. Verify: `node --test test/nav.test.js`.
- [ ] 1.2 [sonnet] Bubble markup, `ui/assets/redesign.css`, dock path, clock margin. Verify: screenshot 1920×1080 vs
      mockup tab 2.
- [ ] 1.3 [sonnet] `homeMode`, `toggleMode`, zone `mode`, LT/RT + `[` `]` + click, remembered mode, new `fitGrid`.
      Verify: P1 acceptance checks (6×4 at 1080p, sizes, reload keeps place, pause window).
- [ ] 1.4 [sonnet] Remove category pill/dropdown leftovers (grep list in spec). `npm test`.

### P2 Settings — `P2-settings.md` + `P2-settings-rows.md`
- [ ] 2.1 [sonnet] `settingsui.js` engine + CSS + `test/settingsui.test.js`, demo behind `?settings2=1`.
      Verify: test green; demo page works with keys and mouse.
- [ ] 2.2 [sonnet] `SM` model + `settingspages.js`, one section per commit: Sound, Display, Controllers, Games
      (+ keys, emulators), Movies & shows (+ videochecks, about), Network (+ netchecks, wifidetails, share),
      System (+ updatelog, kiosklogin), Power. Verify each: every row of that section in the rows table, by keys
      and mouse, values persist after reopening and server restart.
- [ ] 2.3 [opus] Mappings editor into `#maps-overlay` (P2 §5). Verify: its acceptance list (Settings, Controllers
      page, pause window; unsaved warning; dropdowns).
- [ ] 2.4 [sonnet] Switch-over: `openSettings` -> SettingsUI; `pollGamepad`/keydown wiring; Yes/No power dialog;
      raise `#guide-overlay`; drop the flag. Verify: P2 §8 checks; pad checklist (`VERIFY.md` §4) if a pad is around.
- [ ] 2.5 [sonnet] Delete old overlay markup/CSS/dead functions (P2 §6, grep each id). Verify: `npm test`,
      Playwright smoke with no console errors.
- [ ] 2.6 [sonnet] Screenshots of every Settings page, 1280/1920, light/dark.

### P3 Import — `P3-import.md` (needs README Q2, Q6)
- [ ] 3.1 [sonnet] New Import + Pick a folder UI in `importui.js` ("Use this folder" button, Stop watching with
      confirm, clickable hints). Verify: mouse-only add/remove flow; pad/keys; Settings Change folder… with a pad.
- [ ] 3.2 [sonnet] *(Q2 = yes)* `autoCommit` + stable-size rule + `import.autoSort` config; tests. Verify:
      `node --test test/importer-*.test.js test/server-import.test.js`.
- [ ] 3.3 [sonnet] *(Q2 = yes)* "Needs you" section, per-file commit, Undo toast. *(Q2 = no)* "Waiting for you (n)"
      row opening today's Review list.
- [ ] 3.4 [opus] *(Q2 = yes)* Safety review of 3.2-3.3.
- [ ] 3.5 [sonnet] Settings row "Sort recognised files automatically".

### P4 Media — `P4-media.md` (needs README Q1, Q3, Q4)
- [ ] 4.1 [sonnet] Config `media.layout`; show tiles `progress` + `resumeLabel`; tests.
- [ ] 4.2 [sonnet] `mediahome.js` pure helpers + `test/mediahome.test.js`.
- [ ] 4.3 [sonnet] Rows layout with real posters (`tile.art`), status colours, wiring in `index.html`.
- [ ] 4.4 [sonnet] Shelf layout.
- [ ] 4.5 [sonnet] Settings row "Media page layout", live switch, persisted.
- [ ] 4.6 [opus] Focus-model review (Games / Media / bubble / dock / Controllers; pad + keys + mouse; art poll).
      Verify 4.3-4.6: P4 acceptance; screenshots both layouts × 3 sizes × 2 themes.

### P5 Auto-Done — `P5-auto-done.md` (independent; can run any time)
- [ ] 5.1 [sonnet] `watch.js` rule + `resumeFrom`; tests.
- [ ] 5.2 [sonnet] Progress handler + `itemstate` fields; tests.
- [ ] 5.3 [sonnet] `media.autoDone` setting + Settings row.
- [ ] 5.4 [opus] Sync merge review (`ui/lib/netsync.js`).
      Verify: `node --test test/watchstate.test.js test/server-media.test.js test/netsync.test.js`.

### Finish
- [ ] F.1 `npm test` (full, once). Playwright smoke (`VERIFY.md` §2) clean.
- [ ] F.2 Final screenshots next to the mockups; update this file to its final form (built, app map, files touched,
      how to test, known issues / unverified: posters with a real TMDB key, pad on real hardware, Windows emulator
      rows).

## Status
Plan written (this folder). Build not started. Unverified assumptions: `/api/settings` emulator fields
(`manual`, `emulatorsDir`, `flatpak`) as used in `refreshSettings` `:5199-5226`; `nextEpisode()` exposes
`season`/`episode` for `resumeLabel` (`ui/lib/media/series.js:40-50`); empty fixture files are listed by the scanners.
