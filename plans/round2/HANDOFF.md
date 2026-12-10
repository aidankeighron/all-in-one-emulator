# Round 2 handoff checklist

The resume point. Read [README.md](README.md) once (current state, decisions, corrections, open questions), then work
down this list in order. Each piece's spec has the files, data shapes, steps and acceptance checks.

## Rules

- Follow the owner's model routing (`~/.claude/CLAUDE.md`): you (Sonnet) do the work; **[opus]** items go to an Opus
  subagent with the spec file, the step, the files involved, what was tried, and "done" = the step's acceptance checks;
  ask for a reply of about 12 lines (longer notes in a markdown file it points to). Verify its result before ticking.
  At most 2 subagents at a time; do not delegate small work.
- Tick `[x]` when an item is finished **and verified**; write one line under it if anything was surprising (test
  counts, a deviation, a correction). Also tick the matching Round 2 line in `plans/console-platform/HANDOFF.md`.
- **Commit once per system**: `S4: ...`, `S3: ...`, `S11: ...` (P5 fixes use the prefix of the files they touch),
  ending with the attribution lines the session gives. Plan/doc-only commits use `Plan: ...`.
- Tests run **locally** with `npm test` only. GitHub Actions only build and publish; do not add tests or a test job to
  any workflow.
- Never commit binaries or media (ffmpeg, videos, posters, Playwright browsers), `node_modules`, `ui/bin`, `dist`,
  `cloud-token.txt`, key files, or a TMDB key. Tests generate clips in temp folders at run time.
- Keep every existing test passing; `test/items.test.js` and `test/itemstate.test.js` pass **unmodified**. Adding a
  `process.env.MEDIA_DIR` setup line to the ten server tests (README risk 7) is allowed; changing assertions is not.
- If a spec is wrong about the code, fix it in the same commit (round2 spec and the console-platform spec) and add a
  line under the item here.
- Owner constraints: no 1080p conversion (nothing changes resolution); background jobs pause while an emulator runs;
  TMDB only with the owner's key from Settings; never ship/host/link content; resume keyed by content key; Start over;
  series; controller-only.

## Verify commands

| What | Command |
|---|---|
| Install | `npm ci` |
| All tests | `npm test` |
| One file | `node --test test/<name>.test.js` |
| Menu server | `npm run server` (env `PORT`, `HOME`, `XDG_CONFIG_HOME`, `APPDATA`, `ROMS_DIR`, `MEDIA_DIR`, `EMU_NO_DAEMON=1`, `EMU_NO_HOTKEY=1`) |
| ffmpeg present? | `ffmpeg -hide_banner -version` (container: 6.1.1 at `/usr/bin`) |
| Check an output | `ffprobe -v error -show_streams -show_format -of json <file>` |
| Orphan check | `pgrep -fa ffmpeg` (should be empty after a stream request ends) |

## Do not touch

- Everything in the console-platform HANDOFF "Do not touch" list: `daemon/`, `ui/lib/hotkey.js`, `ui/lib/mappings.js`,
  `ui/lib/saves/*`, `ui/lib/inputconfig*.js`, `ui/lib/virtualpad.js`, `ui/lib/bluetooth.js`, `ui/lib/wiimote*.js`,
  the 127.0.0.1-only binding and `allowed(req)` in `ui/server.js`, game file names and game `title`/`console`,
  `ui/lib/library.js`, `plans/console-platform/reference/*`.
- Also for Round 2: `ui/lib/procs.js`, `ui/lib/runner.js`, `ui/lib/emulatorinstall.js`, `ui/lib/artwork.js` (import
  their exports only); `.github/workflows/*`; `ui/lib/importer/*` except the one export line in `classify.js`;
  `electron/main.js` except the power-save hook (P3 step 3b).

## Step 0

- [x] `npm ci && npm test` (395 pass, 0 fail); record pass/fail counts here (expected about 395 pass, 0 fail). `git status` clean apart
      from `plans/`.
- [x] Commit this plan if not yet committed: `Plan: Round 2 (S4, S3, S11 slice 2)`.
- [x] Ask the owner README's 3 open questions in **one** message, recommended answer first. Do not wait: P2 needs none
      of them; use the recommended answers if there is no reply by the step that needs them, and note it here.

## 1. Research ([R1-research.md](R1-research.md))

- [x] **[opus]** R-FFMPEG, R-HDR, R-TMDB -> `plans/console-platform/research.md`, commit `Plan: research ...`.
      The owner runs this separately: if `research.md` already has the three sections, tick and go on. If not, continue
      with the fallbacks in R1 and write here which ones were used.
      Verify: the file exists, each item has sources with dates and a "what the code must do" line.

## 2. S4 video compatibility ([P2-s4-video.md](P2-s4-video.md))

- [x] P2.1 [sonnet] `video/ffmpeg.js`, `video/probe.js`, `video/cache.js`, `test/video-fixtures.js`,
      `test/video-ffmpeg.test.js`, `test/video-probe.test.js`.
      Verify: `node --test test/video-ffmpeg.test.js test/video-probe.test.js` (real ffmpeg parts run in the container).
- [x] P2.2 [sonnet] `video/plan.js` + `test/video-plan.test.js` (pure, all table rows).
      Verify: `node --test test/video-plan.test.js`.
- [x] P2.3 **[opus]** `video/stream.js` + `test/video-stream.test.js`.
      Verify: the test passes; run it twice and `pgrep -fa ffmpeg` is empty afterwards; read the diff for Windows
      `taskkill /T /F` and per-key single stream.
- [x] P2.4 [sonnet] `video/subs.js`, `video/jobs.js` + `test/video-subs.test.js`, `test/video-jobs.test.js`.
      Verify: both tests; jobs test shows freeze(true) then freeze(false) and never two running.
- [x] P2.5 [sonnet] `video/routes.js`, server wiring, caps report in `index.html`, `test/video-routes.test.js`;
      S4 spec "As built" + corrections; commit `S4: probe, play plans, remux/transcode fallback, subtitles`.
      Verify: `npm test` green; `npm run server` starts; `curl -s localhost:3000/api/video/status` shows ffmpeg found.

## 3. S3 movie player and series ([P3-s3-player-series.md](P3-s3-player-series.md))

- [x] P3.1 [sonnet] classify exports, `media/scan.js`, media root in `items.js` (+ `ensureContentKey`), server refresh,
      `MEDIA_DIR` lines in ten server tests; `test/media-scan.test.js`, `test/items-media.test.js`.
      Verify: those tests, `test/items.test.js` unmodified and green, `npm test` green.
- [x] P3.2 [sonnet] `media/series.js` + `test/series.test.js`.
- [x] P3.3 [sonnet] `itemstate.markWatched`, legacy-mirror skip, `media/watch.js`, `media/routes.js` (watch/progress/
      show/items/art), media tiles in `/api/games`, group order in `nav.js`, `/api/favorites` for media;
      `test/watchstate.test.js`, new `test/nav.test.js` cases.
      Verify: tests; `test/itemstate.test.js` unmodified and green; `curl /api/games` with a temp `MEDIA_DIR` lists a
      movie tile and one show tile.
- [x] P3.3b **[opus]** `mediaPlaying()`, idle uses it, `onMediaPlaying` hook, `powerSaveBlocker` in `electron/main.js`.
      Verify: the server-media hook test; read the main.js diff (one blocker at most, stopped on false and on quit).
- [x] P3.4 [sonnet] `ui/assets/playerlogic.js` (+ `test/playerlogic.test.js`), `ui/assets/playerui.js`, hooks in
      `index.html` (`pollGamepad` after `cf.open`, `keydown`, `homeGridActive`, `padScroll`, `activate`, tile clicks).
      Verify: test; quick manual run in `npm run server` with a WebM in `MEDIA_DIR` (keyboard is enough here; P5 does the pad).
- [x] P3.5 [sonnet] tiles (art/title card, progress bar, badge), show-tile A/Y/X, episode sheet, autoplay countdown,
      Continue watching, media prefs (`autoplayNext`).
      Verify: manual run as above; `npm test` green.
- [x] P3.6 [sonnet] `media/tmdb.js`, TMDB config + routes, Settings -> Movies tab, fix-match screen, art route;
      `test/tmdb.test.js`. (Check `research.md` R-TMDB first.)
      Verify: test (no key -> zero fetch calls; key never in captured logs); `GET /api/settings` has no key value.
- [x] P3.7 [sonnet] `test/server-media.test.js`, README "Movies and shows", S3 spec "As built" + corrections; commit
      `S3: movie player, resume, series, TMDB metadata`.
      Verify: `npm test` green; `git show --stat` has no media or binaries.

## 4. S11 slice 2 ([P4-s11-ffmpeg-fixit.md](P4-s11-ffmpeg-fixit.md))

- [x] P4.1 [sonnet] `emulators.json` `tools.ffmpeg`, `config` ffmpeg dir, `video/ffmpeginstall.js`;
      `test/tools-sources.test.js`, `test/ffmpeginstall.test.js`. (Sources per R-FFMPEG and owner Q1.)
- [x] P4.2 [sonnet] install/locate/fixit routes, setup item + `setupui.js`, new `test/setup.test.js` cases.
- [x] P4.3 [sonnet] `ui/lib/fixit.js` + `test/fixit.test.js`, Video checks block, README ffmpeg subsection, S11 spec
      note; commit `S11: ffmpeg download on Windows, setup item, Fix-it video checks`.
      Verify: `npm test` green; `curl -s localhost:3000/api/fixit` lists 4 checks.

## 5. Browser drive ([P5-browser-drive.md](P5-browser-drive.md))

- [x] P5 [sonnet] headless Chromium (Playwright) + fake pad + generated WebM/MKV against `npm run server`; fix what
      breaks (commit with the right prefix); record in S3 (and S4) "As built".
      Verify: no `pageerror`; every numbered check in P5 step 3 passed or fixed; nothing generated is committed.

## Finish

- [x] `npm test` green; both HANDOFFs ticked; `plans/console-platform/README.md` research table and HANDOFF notes updated.
- [ ] Merge to `master` and push, as the owner's Round 2 start prompt asks (`plans/console-platform/START-ROUND2-PROMPT.md`).
      Do not push before that point unless the owner asks.
- [ ] Report to the owner: what was built, test counts, deviations, and the owner-only checks below.

## Owner-only checks (cannot be done in the cloud container)

1. A real TMDB key: posters and episode names fetched; the key is not in any log or in `GET /api/settings`.
2. Real files: a DTS/TrueHD MKV plays with sound in Electron; seeking in remux mode; a 4K HEVC file (direct on a GPU
   that decodes it, else transcode with the 4K warning); an HDR file (tone-mapped or the warning); PGS burn-in.
3. A real controller through the whole flow: Movies, player controls, Start over, episode sheet, autoplay, Settings ->
   Movies; Back + Start during a movie does nothing.
4. A long movie with the idle action set to sleep/screen: the screen stays on while playing; idle works again after.
5. Starting a game while a subtitle job runs pauses it; it continues after the game.
6. Windows: the setup "Download ffmpeg" button on a clean PC; Locate with a hand-installed ffmpeg; Fix-it on a GPU
   machine shows the hardware encoder.
7. Resume across days: close mid-movie, reopen another day, resumes within 5 s.

## Notes from sessions

2026-12-10: owner answered Q1 yes (GPL build), Q2 yes, Q3 yes. S4 built, 450 tests pass.
