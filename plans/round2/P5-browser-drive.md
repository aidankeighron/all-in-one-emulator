# P5 Headless Chromium drive of the player and series screens

Builder: [sonnet]. After P4 is committed. Fix what breaks (commit fixes as `S3: ...` or `S4: ...` by the files they
touch), then record the run in `plans/console-platform/S3-movie-player-series.md` "As built" (and one line in the S4
"As built" for stream/caps findings). Same method as the S1/S2 drives (see their "As built" sections).

The drive script and generated videos are **not committed** (scratchpad or a temp folder only). Never commit media.

## Why WebM

Playwright's bundled Chromium is built without proprietary codecs (no H.264/AAC); Electron has them. So the drive plays
**VP9/Opus WebM** files (direct mode), and checks the H.264 remux/transcode streams over HTTP with ffprobe. Record the
caps the page reported (expect `h264: false` in Playwright Chromium). If `xvfb-run` exists and `npm ci` installed
Electron, optionally repeat the player part through Playwright's `_electron.launch({ args: ['.', '--no-sandbox'] })`
under `xvfb-run` to play the H.264 remux path for real; skip without failing if either is missing.

## Steps

1. **Setup** (scratch dir `$T`, e.g. under the session scratchpad):
   - `npx -y playwright@latest install chromium` (if the proxy blocks the browser download, read `/root/.ccr/README.md`;
     if still blocked, record "drive not possible: <host> blocked" in HANDOFF and stop P5).
   - Folders `$T/home`, `$T/cfg`, `$T/roms/wii` (one fake `Alpha.iso` with a few bytes so the grid has a game),
     `$T/media`.
   - Videos (different patterns so content keys differ):
     ```
     ffmpeg -f lavfi -i testsrc2=size=320x240:rate=25 -f lavfi -i sine=frequency=440 -t 20 -c:v libvpx-vp9 -b:v 200k -g 25 -c:a libopus "$T/media/Movies/Tiny Test (2020)/Tiny.Test.2020.webm"
     ffmpeg -f lavfi -i smptebars=size=320x240:rate=25 -f lavfi -i sine=frequency=330 -t 8 -c:v libvpx-vp9 -b:v 150k -g 25 -c:a libopus "$T/media/Series/Test Show/Season 01/Test Show - S01E01.webm"
     ffmpeg -f lavfi -i mandelbrot=size=320x240:rate=25 -f lavfi -i sine=frequency=550 -t 8 -c:v libvpx-vp9 -b:v 150k -g 25 -c:a libopus "$T/media/Series/Test Show/Season 01/Test Show - S01E02.webm"
     ffmpeg -f lavfi -i testsrc=size=320x240:rate=25 -f lavfi -i sine=frequency=660 -t 10 -c:v libx264 -g 25 -c:a ac3 "$T/media/Movies/Remux Test (2021)/Remux.Test.2021.mkv"
     ```
     plus a sidecar `Tiny.Test.2020.en.srt` with two cues (0-3 s, 4-8 s).
   - Server: `HOME=$T/home XDG_CONFIG_HOME=$T/cfg APPDATA=$T/cfg ROMS_DIR=$T/roms MEDIA_DIR=$T/media EMU_NO_DAEMON=1
     EMU_NO_HOTKEY=1 PORT=3123 npm run server` (background; wait for "Menu running at").
2. **Fake pad**: `page.addInitScript` replaces `navigator.getGamepads` with one standard pad
   (`mapping: 'standard'`, 17 buttons `{ pressed, value }`, 4 axes, `connected: true`, `timestamp` bumped on change) and
   exposes `window.__pad.press(name, ms = 120)` / `hold` / `release` for `a b x y lb rb lt rt back start up down left
   right` (button indices 0 1 2 3 4 5 6 7 8 9 12 13 14 15; LT/RT set `value` 1). Collect `pageerror` and console errors.
3. **Drive** `http://localhost:3123` (window 1280x720), waiting on DOM state rather than fixed sleeps:
   1. Caps report: `GET /api/video/status` shows `capsReported: true`; note the caps.
   2. RT steps categories until the pill says Movies; the Movies tiles show "Tiny Test" and "Remux Test" (title cards,
      no key); Series shows one "Test Show" tile with badge 2.
   3. On "Tiny Test" press A: `#player-overlay` opens, `video.paused === false` within 5 s, info line says direct.
      At about 5 s: Right -> about 15 s, Left -> about 5 s; RT -> clamped near the end, LT -> 0 (the clip is 20 s,
      shorter than one 60 s step). Y opens the subtitles menu, pick English, a cue becomes active
      (`textTracks[0].activeCues`). Up shows the bar, Down hides it.
   4. At about 8 s press B: overlay closes; `GET /api/media/<id>/watch` has `positionSec` about 8; the tile shows a
      progress bar; Continue watching (LT/RT to it) lists "Tiny Test".
   5. A again: resumes at about 3 s (8 - 5). Start -> `askChoice` -> A on "Start over": `currentTime < 1`.
   6. Let it play to the end (or seek near the end): watched is true; it leaves Continue watching after `loadGames()`.
   7. Series: on "Test Show" press Y -> episode sheet lists S01E01, S01E02; A on E01 plays; seek near the end, `ended`
      shows the 10 s countdown; B cancels once (stays), then play again to end and let the countdown run: E02 starts.
   8. "Remux Test" (H.264 + AC-3): plan says remux; in Playwright Chromium the `<video>` errors, the page posts
      `playback-error`, plan goes to transcode, errors again, and the player shows the message without page errors.
      Separately `curl -s "http://localhost:3123/api/media/<id>/stream-start?start=4"` and save
      `.../stream?start=<startSec>` for 3 s; `ffprobe` shows `mov,mp4`, H.264 320x240, AAC. After the curl ends,
      `pgrep -f "ffmpeg.*Remux.Test"` finds nothing within 2 s.
   9. Settings -> Movies (LB/RB to the tab): TMDB row says "No key"; Video checks lists 4 rows (ffmpeg ok,
      h264-encoder warn in the container). Do **not** enter a real key.
   10. Keyboard pass: Escape closes the player, Space pauses, `]`/`[` still step categories on the grid, and LT/RT
       inside the player seek instead of changing the category.
4. **Fix** anything that fails (page errors, wrong focus, a key or button that leaks to the grid behind the player),
   rerun the failing part, `npm test` green, commit.
5. **Record** in S3 "As built": date, method, fixtures, each numbered check passed/failed/fixed, caps seen, what was
   fixed, and "Not tested: real controller, Electron H.264/HEVC playback (unless the optional Electron run passed),
   real TMDB key, 4K/HDR/DTS files, GPU encoders, Windows ffmpeg download". Tick P5 in [HANDOFF.md](HANDOFF.md).

## Acceptance

All of step 3 passes (or is fixed) with no `pageerror`; the run is written in the S3 "As built"; no media, script or
browser files are committed (`git status` shows only intended source/doc changes).
