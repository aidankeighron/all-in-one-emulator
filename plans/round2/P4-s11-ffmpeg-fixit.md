# P4 S11 slice 2: ffmpeg download on Windows, setup item, Fix-it video checks

Design record: [`plans/console-platform/S11-install-update-troubleshoot.md`](../console-platform/S11-install-update-troubleshoot.md)
(slice table row 2 and the `FixCheck` shape; the content guard there is **cancelled**, do not build it).
Needs P2 (uses `ui/lib/video/ffmpeg.js`) and P3 step 6 (the Settings -> Movies tab). Commit:
`S11: ffmpeg download on Windows, setup item, Fix-it video checks`.

Detection is already done in P2 step 1 (`ffmpeg.js`: config dir, tools dir, PATH, known folders). This slice adds the
Windows download, "Locate", the first-run setup item, `ui/lib/fixit.js`, `GET /api/fixit` and the "Video checks" UI.

Owner rules: ffmpeg is **never bundled** in the repo, the installer or a release, and never committed; it is fetched
from the vendor only when the user presses the button. Downloads never start while a game runs.

## Files

New: `ui/lib/video/ffmpeginstall.js`, `ui/lib/fixit.js`, `test/ffmpeginstall.test.js`, `test/fixit.test.js`,
`test/tools-sources.test.js`.
Changed: `emulators.json` (top-level `tools`), `ui/lib/config.js` (`getFfmpegDir`/`setFfmpegDir`), `ui/lib/setup.js`
(+ `test/setup.test.js` new cases only), `ui/assets/setupui.js`, `ui/server.js`, `ui/index.html` (Video checks block in
Settings -> Movies), `README.md`.
Do not touch: `ui/lib/emulatorinstall.js` (import `findDownload`, `download`, `unzip` only), `ui/lib/runner.js`.

## Data shapes

```jsonc
// emulators.json, new top-level key next to "emulators" (every existing reader only uses manifest.emulators)
"tools": {
  "ffmpeg": {
    "name": "ffmpeg",
    "description": "Plays MKV, AC-3/DTS sound and other formats the menu cannot play directly",
    "linux": { "hint": "Install it with your package manager, for example: sudo apt install ffmpeg (Ubuntu) or sudo dnf install ffmpeg (Fedora, RPM Fusion)" },
    "windows": {
      "download": "https://ffmpeg.org/download.html#build-windows",
      "release": [
        { "api": "https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/latest", "asset": "win64-gpl\\.zip$" },
        { "api": "https://api.github.com/repos/GyanD/codexffmpeg/releases/latest", "asset": "essentials_build\\.zip$" }
      ]
    }
  }
}
```

Exact entries come from R-FFMPEG and the owner's answer to README Q1 (GPL recommended; for LGPL use
`win64-lgpl\\.zip$` and drop the gyan source, which is GPL only). The values above are the planner's best guess, not
verified against the live servers: say so in the README like the emulator sources.

```ts
type FixCheck = { id: string; title: string; status: 'ok' | 'warn' | 'fail' | 'unknown'; message: string;
  fix?: { label: string; action: string /* POST route */ } };   // from S11
```

## Steps

### Step 1 [sonnet] sources, config, installer

- `emulators.json`: add `tools` as above.
- `config.js`: `getFfmpegDir()` / `setFfmpegDir(dir | '')` (`config.json` `video.ffmpegDir`); P2's `createFfmpeg` gets
  `getOverrideDir: () => config.getFfmpegDir()`.
- `ui/lib/video/ffmpeginstall.js`: `installFfmpeg({ sources, toolsDir, fetchImpl, onLine, platform })`:
  non-Windows -> throws `{ code: 'manual', message: tools.ffmpeg.linux.hint }`. Windows: `findDownload({ sources })`,
  `download()` to `<toolsDir>/../.ffmpeg-download.zip` with the same progress lines as `emulatorinstall.install`,
  `unzip()` into `<toolsDir>.new`, check that some `**/bin/ffmpeg.exe` **and** `ffprobe.exe` exist (else fail
  "the download did not contain ffmpeg.exe and ffprobe.exe"), replace `<toolsDir>` with the staging folder, clean up the
  zip and staging folder in `finally`. Resolves 0/1 like `emulatorinstall.install`.
- `test/tools-sources.test.js`: `tools.ffmpeg.windows.release` is a non-empty list, each has `api` or `query`,
  `asset` compiles as a RegExp; `buildCategories(manifest)` output is unchanged by the new key; `roms.folderMap` works.
- `test/ffmpeginstall.test.js`: fake `fetchImpl` answering a releases API JSON and serving a zip built in the test with
  `yazl` (already a dependency) containing `ffmpeg-x/bin/ffmpeg.exe` and `ffprobe.exe` (a few bytes each) -> installed
  under a temp `toolsDir`, and `createFfmpeg({ platform: 'win32', toolsDir, execFileImpl: fake })` finds it there; a zip
  without `ffprobe.exe` -> returns 1 and leaves no `toolsDir`, no `.new`, no zip; Linux -> `manual` with the hint.

### Step 2 [sonnet] routes, setup item

`ui/server.js` (next to the S4 video routes, or inside `routes.js` with injected deps):

| Route | Answer |
|---|---|
| `POST /api/video/ffmpeg/install` | 409 `busy` while `isGameRunning()`; 400 `manual` + hint off Windows; else a job like `startJob` (`{ id, kind: 'ffmpeg', state, lines }` in the same `jobs` map, polled at `/api/jobs/:id`); on success `ffmpeg.find({ force: true })` |
| `POST /api/video/ffmpeg/locate` `{ path }` | absolute folder containing ffmpeg and ffprobe (`.exe` on Windows) -> `setFfmpegDir`; `''` forgets; 400 otherwise; answers `GET /api/video/status` |
| `GET /api/fixit` | `{ checks: FixCheck[] }` from `fixit.list()` |

`setup.js`: inject `probeFfmpeg: async () => ({ found, version })` (default `{ found: true }` so existing tests are
unaffected); item `{ id: 'ffmpeg', title: 'ffmpeg (movies)', state: found ? 'ok' : (win32 ? 'todo' : 'info'),
detail: found ? 'Found (version …).' : win32 ? 'Needed for MKV files and AC-3/DTS sound. Downloaded from its own
site when you press the button; never bundled.' : <linux hint>, action: found || !win32 ? null : { id: 'ffmpeg',
label: 'Download' } }`. It is optional: setup can be finished without it. `setupui.js`: `a.id === 'ffmpeg'` POSTs
`/api/video/ffmpeg/install` and polls like the emulator install. `test/setup.test.js`: new cases only (Windows todo with
action, Linux info without action, found ok).

### Step 3 [sonnet] `fixit.js`, Video checks UI, README, commit

`ui/lib/fixit.js`: `createFixit({ checks })` where each check is `{ id, title, run: async () => Partial<FixCheck> }`;
`list()` runs them all in parallel with a 15 s timeout each (timeout or throw -> `unknown` with the message); results in
the given order. Round 2 checks (built in server.js from `ffmpeg`, `videoRoutes` caps, platform):

| id | ok | warn | fail / unknown |
|---|---|---|---|
| `ffmpeg` | "ffmpeg <version> (<source>)" | version below R-FFMPEG minimum | fail "Not found"; fix `Download ffmpeg` -> `/api/video/ffmpeg/install` on Windows; Linux message = hint |
| `h264-encoder` | "Hardware encoder: h264_nvenc" (first hardware one) | "Only software encoding (libx264): 4K files may stutter when converted" | fail "This ffmpeg cannot make H.264, so some files will not play"; unknown without ffmpeg |
| `video-decode` | "Plays directly: H.264, HEVC, VP9, AV1 …" from reported caps | HEVC not playable: "HEVC files are converted live (needs a good CPU or GPU encoder)" | unknown "Open the menu window once so it can report what it plays" |
| `hdr` | `zscale` and `tonemap` filters present | missing: "HDR movies may look washed out" | unknown without ffmpeg |

UI: Settings -> Movies "Video checks" block (left empty in P3): one row per check (status icon, title, message), A on a
row with `fix` POSTs the action, shows job lines from `/api/jobs/:id`, then reloads `GET /api/fixit`; a "Locate
ffmpeg…" button (uses `window.electronAPI.pickFolder()` when present; hidden in a plain browser). Controller reachable.

`test/fixit.test.js`: injected checks -> statuses and order kept; a throwing check -> `unknown`; a slow check times out
(inject a short timeout); the four Round 2 check builders (exported pure functions taking `{ found, version, encoders,
caps, filters, platform }`) give the table's statuses, and the Windows fix action is present only on win32.

README: "ffmpeg" subsection under "Movies and shows" (what it is for, Linux package command, Windows button in setup and
Settings -> Movies, Locate, never bundled, sources not verified against live servers).

`npm test` green; add a "Slice 2 as built" note to `plans/console-platform/S11-install-update-troubleshoot.md`; tick
both HANDOFFs; commit `S11: ffmpeg download on Windows, setup item, Fix-it video checks`.

## Acceptance

Container: the three new test files pass; `test/setup.test.js` passes with new cases; `GET /api/fixit` returns the four
checks (ffmpeg ok with `/usr/bin/ffmpeg` in the container; `h264-encoder` ok-or-warn depending on whether a hardware
test encode passes, which in the GPU-less container means warn with libx264); `npm test` green.
Owner: on a clean Windows PC the setup Download button installs ffmpeg and an MKV with AC-3 then plays; Locate with a
hand-installed ffmpeg; Fix-it rows on a GPU machine show the hardware encoder.
