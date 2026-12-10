# Round 2 plan: video pipeline (S4), movie player and series (S3), ffmpeg + Fix-it (S11 slice 2)

Planned 2026-12-10 by Opus on branch `ccr-fbb1d1f3-dukg0q`, from `plans/console-platform/` (README, DECISIONS, HANDOFF,
S4, S3, S11) checked against the code. Work from [HANDOFF.md](HANDOFF.md). This folder is the execution plan for
Round 2; the system specs in `plans/console-platform/` stay the design record and get their "As built" notes.

## Goal

The owner's own movies and shows play inside the menu, controller only, at original quality:

1. Probe each video, play it directly when Electron can, otherwise remux (or, only when the video codec cannot be
   decoded, transcode at the same resolution) live from ffmpeg; subtitles as WebVTT.
2. Movies and Series categories with tiles, a player overlay with resume (keyed by content key), Start over, series
   with seasons/episodes and next-episode autoplay, Continue watching, TMDB posters with the owner's own key.
3. ffmpeg found on Linux/Windows, a one-click download on Windows from sources kept in config, and the first Fix-it
   checks (ffmpeg present, hardware encoders found).
4. One headless-Chromium drive of the new screens, written into the spec "As built".

## Pieces (in order)

| # | Spec | Commit prefix | Builder |
|---|---|---|---|
| 1 | [R1-research.md](R1-research.md): R-FFMPEG, R-HDR, R-TMDB -> `plans/console-platform/research.md` | `Plan: ...` | [opus] (owner runs it separately) |
| 2 | [P2-s4-video.md](P2-s4-video.md): S4 steps 1-5 | `S4: ...` | [sonnet], step 3 `stream.js` [opus] |
| 3 | [P3-s3-player-series.md](P3-s3-player-series.md): S3 steps 1-7 | `S3: ...` | [sonnet] (+ one [opus] review) |
| 4 | [P4-s11-ffmpeg-fixit.md](P4-s11-ffmpeg-fixit.md): S11 slice 2 | `S11: ...` | [sonnet] |
| 5 | [P5-browser-drive.md](P5-browser-drive.md): headless Chromium drive | `S3: ...` (or `S4:` for fixes in S4 files) | [sonnet] |

## Current state (verified in the code, 2026-12-10)

- `npm test` = `node --test test/*.test.js`; last recorded 395 tests, 0 failures (console-platform HANDOFF S13.10).
  `node_modules` is not installed in this checkout: run `npm ci` first. Node 22 in the container.
- `ffmpeg`/`ffprobe` 6.1.1 (Ubuntu, `--enable-gpl`, libx264, libzimg, libplacebo) are at `/usr/bin` in the cloud
  container, so video tests can run here. Its `-encoders` list shows `h264_nvenc`, `h264_qsv`, `h264_vaapi` although
  the container has no GPU: listing is not proof, a test encode is (S4 decision kept).
- No video, media or TMDB code exists. Relevant pieces that do exist:
  - `ui/lib/items.js` item store: **games only**. `refreshFrom(scanned, romsDir)` hard-codes `root === 'games'` in move
    detection and missing marks, `touch()` calls `hashCache.get('games', ...)` and `abs(getRomsDir(), ...)`. Content
    keys (`quickKey`, `q1:` + sha256 of size + first/last MiB) are computed **in the background**, so a just-imported
    file has `contentKey: null` for a while.
  - `ui/lib/itemstate.js`: `getWatch(contentKey)` / `setWatch(contentKey, {positionSec, durationSec, watched})` exist;
    `setMark()` always mirrors into `config.json` favorites/backlog by `item.path` (legacy, games only).
  - `ui/lib/serve.js` `serveFile(req, res, file, type)`: Range/206/416/HEAD. Good for direct play.
  - `ui/lib/procs.js` only freezes/continues process trees (`freeze(pids, on)`, SIGSTOP/SIGCONT on Linux, a PowerShell
    `NtSuspendProcess` helper on Windows) and lists children (`tree(pid)`). It does **not** say whether an emulator runs.
    That is `isGameRunning()` in `ui/server.js` (`!!current || launching || restarting`).
  - `ui/lib/runner.js` `forceKill(emu, child)`: Windows `taskkill /PID <pid> /T /F`.
  - `ui/lib/emulatorinstall.js`: `findDownload({sources})` (GitHub/Forgejo-style `api` + `asset` regex, or `query`),
    `download(url, file, {onProgress})`, `unzip(zip, dir)`. Reusable for the ffmpeg download.
  - `ui/lib/importer/` (S2) moves movies to `<mediaDir>/Movies/<Title (Year)>/<file>` and episodes to
    `<mediaDir>/Series/<Show>/Season NN/<file>` (season 0 -> `Specials`). `classify.js` has `parseEpisode` and
    `parseMovie` but exports only `classify`, `VIDEO_EXT`, `SUB_EXT`, `ARCHIVE_EXT`.
  - `ui/lib/config.js`: `getMediaDir()` (env `MEDIA_DIR`, else `config.json` `mediaDir`, else `~/Videos/Emulator Menu`
    packaged or `<repo>/media` from source; `/media` is gitignored). `config.json` is written `0600`.
  - `ui/lib/categories.js` already has `movies` and `series` categories (type `movies`/`series`) and the virtual
    `continue` category. `ui/assets/nav.js` `itemsIn()` already implements `continue` (items with `g.resume`, newest
    `resume.updatedAt` first) and filters typed categories by `g.categoryId`.
  - `ui/server.js`: one `createServer` with a long `if (route === ...)` chain; API needs `allowed(req)` (Host must be
    localhost/127.0.0.1; non-GET needs a localhost `Origin`). `GET /api/games` refreshes games and returns
    `{games, categories, ...}`; `POST /api/favorites` sets a mark by `itemId` but **only for game records** (a media
    record becomes `null`, then the path check answers 400 `not_owned`). `/api/art/:id` serves game covers only.
  - `ui/lib/idle.js`: after N idle minutes the screen goes dark or the computer **sleeps** unless `gameRunning()`;
    a playing movie is not a game, so today it would sleep mid-movie. `electron/main.js` has no `powerSaveBlocker`.
  - `ui/index.html` (5,846 lines): `pollGamepad()` is one `if/else if` chain over open overlays (`pw`, `SetupUI`,
    `ImportUI`, `cf`, `pm`, `dd`, ...), then the home grid; a matching `keydown` chain. `st.a`/`st.b` are press edges;
    `st.ltv`/`st.rtv` analog triggers; `homeGridActive()` gates LT/RT category steps. Screens added since S2 live in
    their own asset files with `{ open, pad(st), key(e) }` (`ui/assets/importui.js`, `setupui.js`). A tile's A opens
    `openSaveSheet(game)` (save slots). `askChoice(title, text, choices)` is the menu-style confirm (z-index 80);
    `askPassword(text, then, {title, submit})` is a controller text entry (z-index 85, max 128 characters).
    Menu music: `Sfx.duck(true|false)`. Settings tabs: `TABS = ['games','general','mappings','library','system']`.
  - `electron/main.js` windows already set `autoplayPolicy: 'no-user-gesture-required'`; it passes hooks to
    `server.start({ onGameState, onPause, onRestart, onActivity, packagedUpdater })`.
  - `emulators.json` has only `emulators: [...]`; every reader (`roms.folderMap`, `buildCategories`, classify) reads
    `manifest.emulators` only, so a new top-level `tools` key is safe.
  - Ten server tests (`server-items`, `server-settings`, `server-categories`, `server-library`, `server-players`,
    `server-saves`, `server-update`, `server-validate`, `server-bluetooth`, `e2e-controllers`) do not set
    `MEDIA_DIR`, so they fall back to `<repo>/media`. Empty in the container, but on the owner's machine a real
    `<repo>/media` would change their game counts once `/api/games` includes media.
- No Fix-it code or screen exists (`ui/lib/fixit.js` is new). First-run setup is `ui/lib/setup.js` + `setupui.js`.

## Decisions for Round 2 (and why)

1. **Media in the item store, same file.** `items.js` gets a `media` root next to `games` (generalise by root, do not
   fork). One store keeps ids, moves and missing-file rules identical for games and movies. Media ids:
   `sha1("<categoryId>:<relPath>").slice(0,12)` (S3 spec), `relPath` relative to `mediaDir` with `/`.
2. **Content key on demand.** Playing or saving progress calls a new `items.ensureContentKey(id)` that computes
   `quickKey` inline (reads at most 2 MiB) when the background key is not ready. Resume is always keyed by content key.
3. **S4 routes before S3 items.** S4 is built first but its routes need media items. The routes live in
   `ui/lib/video/routes.js` with an injected `resolve(id) -> { abs, contentKey, title } | null`, tested with a fake
   resolver on a throwaway HTTP server. In `server.js`, `resolve` uses `items.get(id)` with `root === 'media'` (so it
   answers 404 until S3 step 1 adds media records). `/api/media/:id/file` moves from S3 into S4 (the direct plan needs it).
4. **Caps from `canPlayType` as well as MSE.** Direct play is progressive, so the page reports
   `video.canPlayType(...)` for each codec/container (and `MediaSource.isTypeSupported` only as extra info). AC-3,
   E-AC-3, DTS and TrueHD are treated as never playable in Chromium/Electron (always remux audio to AAC).
5. **Subtitles follow stream offsets.** A remux/transcode stream started at `start=S` begins at video time 0, so
   WebVTT is served shifted: `/api/media/:id/subs/:n.vtt?shift=-S`; the player reloads its `<track>` after each seek in
   those modes. Direct mode uses `shift=0`.
6. **Background jobs pause while an emulator runs** (`isBusy = isGameRunning`): a running job's ffmpeg is frozen with
   `procs.freeze(procs.tree(pid), true)` and continued afterwards (works on Windows through the existing freezer); jobs
   run at low priority (`os.setPriority(pid, 10)`). Live playback streams are not jobs and are never paused.
7. **A playing movie keeps the computer awake.** The server tracks `mediaPlaying()` (a progress report in the last
   30 s with `playing: true`); `idle` uses `isGameRunning() || mediaPlaying()`; a new `onMediaPlaying(on)` start hook lets
   `electron/main.js` hold `powerSaveBlocker.start('prevent-display-sleep')`. Menu music is ducked while the player is open.
8. **Watched rule.** `watched = pos >= 0.92 * dur || (dur >= 1200 && dur - pos <= 180)` (the S3 "3 minutes left" rule
   only for videos of 20+ minutes, else a short clip is "watched" at once). Reopening a watched item whose position is
   in that end zone starts at 0; otherwise at `max(0, positionSec - 5)`. Start over sets position 0, keeps `watched`.
9. **Series tiles, not episode tiles, in `/api/games`.** Movies are returned as items (`kind: 'movie'`), each show as
   one tile (`kind: 'show'`, `categoryId: 'series'`, `itemId` = `sha1('show:' + showFolder).slice(0,12)`). Episodes
   come from `GET /api/media/show/:showId`. Media tiles carry `installed: true`, `remote: false`, `lastPlayed: 0` (so they
   stay out of "Recently played"), and `resume` (movie: its watch entry when in progress; show: next episode's).
10. **Marks on media.** `/api/favorites` accepts media records and show ids; `itemState.setMark` skips the legacy
    `config.json` mirror for anything that is not a game (`item.root !== 'games'`).
11. **Player is its own asset file** `ui/assets/playerui.js` (`window.PlayerUI = { open, pad(st), key(e), play(item) }`),
    like `importui.js`, hooked into `pollGamepad()`/`keydown` right after the `cf.open` branch (so `askChoice` above it
    still gets input) and excluded in `homeGridActive()`. Player z-index 70 (below confirm 80 and keyboard 85).
12. **TMDB key** entered with `askPassword(..., { submit })`; the 128-character cap is raised to 512 for that entry and
    paste (Ctrl+V / `paste` event) is accepted. UI text recommends the **v3 API key** (32 hex, easy on a controller);
    a v4 read token (JWT, about 200+ characters) also works. v3 goes as `api_key=` query parameter, v4 as
    `Authorization: Bearer`. Every error message and log line passes through `redact()` (removes `api_key=...` and
    the key itself). `GET /api/settings` returns `tmdb: { hasKey }`, never the key.
13. **ffmpeg sources in `emulators.json`** under a new top-level `tools.ffmpeg.windows.release` list (same shape as
    `emulators[].windows.release`), downloaded on request to `<configDir>/tools/ffmpeg/`. Never bundled, never committed.
14. **Round 2 Fix-it UI** is a "Video checks" block in a new Settings -> **Movies** tab (with TMDB key, attribution,
    Fetch posters, Refresh). The full Fix-it screen stays Round 5. First-run setup gets an ffmpeg item.
15. **Headless drive uses WebM.** Playwright's bundled Chromium has no H.264/AAC (proprietary codecs; Electron has
    them). The drive plays a generated VP9/Opus WebM (direct), checks the remux stream over HTTP with ffprobe, and
    uses Electron through Playwright only if `xvfb-run` and Electron are available.

## Corrections to the original specs (apply in the matching commit; list them in HANDOFF notes)

| Spec | What it says | What is true / the fix |
|---|---|---|
| S4 Current state | `procs.js` and `isGameRunning()` tell whether an emulator is up | Only `isGameRunning()` (server.js) does; `procs.js` freezes process trees, which S4 jobs reuse to pause |
| S4 decision 3 | caps from `MediaSource.isTypeSupported` / `MediaCapabilities` | Direct play is progressive: use `canPlayType`; AC-3/E-AC-3/DTS/TrueHD never direct in Chromium |
| S4 routes | no route for the renderer's playback error; `/file` only in S3 | add `POST /api/media/:id/playback-error`; `/api/media/:id/file` built in S4 |
| S4 subtitles | WebVTT per track | stream offsets need shifted cues (`?shift=`), else subtitles drift after a seek |
| S4 encoders | NVENC/QSV/VAAPI/AMF, else `libx264` | LGPL Windows builds have no `libx264`; also try `libopenh264`; else "cannot transcode" message (R-FFMPEG decides the build) |
| S3 files | `items.js` "accept a second source" | the store hard-codes `games` in 4 places; generalise by root, keep `test/items.test.js` passing unmodified |
| S3 files | `nav.js` "`continue` rule" | already built in S1; the server only has to fill `resume` |
| S3 marks | star/square/none per item | `/api/favorites` rejects non-game records; `setMark` mirrors paths into `config.json` |
| S3 resume | keyed by content key | content key may be `null` right after import: compute inline (`ensureContentKey`) |
| S3 watched | 92 % or < 3 min left | "3 min left" only for videos of 20+ minutes |
| S3 (missing) | nothing about idle | idle would blank/sleep mid-movie; add `mediaPlaying()` + Electron `powerSaveBlocker`; duck menu music |
| S3 key entry | on-screen keyboard | existing keyboard caps at 128 chars (v4 tokens are longer): raise for this entry, allow paste |
| S3 tiles | tiles for movies/shows | A on a tile opens the save-slot sheet and `installed:false` greys a tile: branch on `kind`, send `installed:true` |
| S11 slice 2 | "ffmpeg detection" | detection is S4 step 1 (`ffmpeg.js`); S11 adds the Windows download, setup item and Fix-it checks |
| S11 | sources "in config" | no such section exists: add `tools.ffmpeg` to `emulators.json` |

## Risks

1. **Live remux seeking** (keyframe alignment, orphan ffmpeg on Windows). [opus] builds `stream.js` with tests.
2. **4K software transcode** cannot keep up on many CPUs; shown up front in the player info line.
3. **HDR / Dolby Vision**: until R-HDR lands, HDR transcodes say "may look washed out"; DV profile 5 can show wrong colours.
4. **HEVC in Electron** depends on the GPU/OS; never assumed, always from caps, with the error downgrade as safety net.
5. **Input regressions** in `pollGamepad()`: the player branch must not let LT/RT change category or A open a save sheet.
6. **TMDB terms** (R-TMDB): attribution text/logo must match before the owner relies on it; key never in repo/logs.
7. **Owner's `<repo>/media`** could change server test counts: add `process.env.MEDIA_DIR = <temp>` to the ten server
   tests listed above (setup line only, no assertion changes).
8. **Cannot be tested in the container**: a real TMDB key, real 4K/HDR/DTS files, a real controller, GPU encoders,
   the Windows ffmpeg download, Electron's own codecs (unless the optional Electron drive runs).

## Open questions for the owner (recommended answer first)

1. **Which ffmpeg build should the Windows download fetch?** Recommended: **a GPL build** (BtbN `win64-gpl` from its
   GitHub releases, or gyan.dev "essentials"), downloaded from the vendor only when you press the button. It includes
   `libx264`, so a movie whose video can't be decoded still plays on a PC without a usable GPU encoder. The app never
   ships or hosts it, so GPL terms on the app don't change. Alternative: an LGPL build (no `libx264`; transcoding then
   needs NVENC/QSV/AMF and fails on other PCs). R-FFMPEG confirms the exact asset names.
2. **Should Movies and Series show up in "Everything"?** Recommended: **yes, after all your games** (games keep their
   current order; movie and show tiles follow, then games from the other computer), and **not** in "Recently played"
   (Continue watching covers them). Alternative: keep Everything games-only.
3. **Autoplay the next episode by default?** Recommended: **yes, with the 10 s countdown B cancels** (as S3 says), plus a
   Settings -> Movies switch to turn it off.

None of these blocks P2 steps 1-4; Q1 is needed by P4 and Q2/Q3 by P3 step 5.
