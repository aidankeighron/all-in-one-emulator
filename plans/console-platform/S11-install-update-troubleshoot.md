# S11 Install, update, troubleshooting, content guard

Status: not started. **Grows every round** (slices below). Builder: [sonnet]; updater signing and rollback [opus] review.
Depends on: S0 for the first slice; each later slice depends on the systems of its round.

## Purpose

One-click setup on Windows and Linux, updates without cloning the repo, a "Fix it" screen that finds and repairs common
problems, and a **content guard** that makes it impossible to commit or ship keys, firmware, games or movies by mistake.

## Current state (verified)

- `ui/lib/updater.js` updates a **git checkout** only (`git fetch`, `pull --ff-only`, `npm install` when
  `package.json`/`package-lock.json` changed). The AppImage is refused ("download the new AppImage"). No signature
  checks beyond git's transport.
- `package.json` scripts: `start`, `server`, `test` (`node --test test/*.test.js`), `dist`, `dist:win`, `build`,
  `build:daemon`, `build:win`, `build:linux`. electron-builder builds AppImage (Linux), NSIS + portable (Windows).
  `scripts/after-pack.js` wraps the Linux binary with `--no-sandbox`. `extraResources` copies `ui/bin` to `bin`.
- `ui/lib/emulatorinstall.js` installs Windows emulators from `emulators.json` `windows.release` sources. **Dolphin has
  no `release` entry** (only a `download` page), so Dolphin cannot be installed by the menu on Windows today. README line
  21 says the download addresses "have not been verified against the live servers".
- There is no CI (`.github/` does not exist) and no git hooks folder.
- No tracked file in the repo has a game, key, archive or video extension (checked with `git ls-files`). Tests write
  fake `prod.keys` files with content like `header_key = 00` into temp folders at run time.

## Content guard (Round 1 slice; the most important part of S11)

`scripts/content-guard.js` (new), a pure Node script with an exported `scan({ files, readFile })` for tests:

- **Inputs**: `git ls-files -z` (tracked) plus `git diff --cached --name-only -z` (staged) by default; `--dir <path>`
  scans a folder (used on the packaged app output); `--asar <file>` lists files inside `app.asar` via `@electron/asar`
  (already a dependency of electron-builder; verify it resolves, else extract with electron-builder's API).
- **Fails on file names**: `prod.keys`, `title.keys`, `dev.keys`, `keys.txt`, `keys.ini`, any `*.keys`; firmware
  layouts (`**/Contents/registered/**`, `*.nca`); game files by every extension in `emulators.json` (`iso rvz wbfs gcm
  ciso gcz wia wad nsp xci nca nro nso`) plus `nsz xcz`; video `mkv mp4 m4v avi mov webm ts m2ts` over 1 MB; archives
  `zip rar 7z` over 50 MB.
- **Fails on content** (text files under 2 MB): lines like `<known key name> = <32+ hex chars>` where the key name
  matches `header_key|master_key_[0-9a-f]{2}|key_area_key_(application|ocean|system)_[0-9a-f]{2}|titlekek_[0-9a-f]{2}|package2_key_[0-9a-f]{2}|bis_key_[0-9a-f]{2}|aes_kek_generation_source|eticket_rsa_kek`
  (case-insensitive), and title-key lines `^[0-9a-f]{32}\s*=\s*[0-9a-f]{32}$`. Existing test content (`header_key = 00`)
  does not match (too short).
- **Allow-list**: `scripts/content-guard.allow` (new, empty at first) for exact paths, each with a reason comment.
  Never allow-list a real key file.
- Output: plain message per hit ("test/x/prod.keys: key files must never be in the repo. Remove it and add it to
  .gitignore.") and exit code 1. Never print matched values.
- **Hooks**:
  - `npm test` runs it through `test/content-guard.test.js` (tests the scanner with fixtures generated in temp folders
    with random hex, and runs the scanner over the real repo expecting zero hits). No change to the `test` script needed.
  - `package.json` script `"guard": "node scripts/content-guard.js"`.
  - `.githooks/pre-commit` (new) runs `node scripts/content-guard.js --staged`; README tells the owner to run
    `git config core.hooksPath .githooks` once (a repo cannot force hooks).
  - `scripts/build.js`: run the guard before electron-builder; `scripts/after-pack.js`: run it with `--dir` on
    `context.appOutDir` and the asar, fail the build on hits.
  - Optional `.github/workflows/guard.yml` (new) running `npm ci && npm run guard && npm test` on push.
- `.gitignore`: add `/media` (S2), `*.keys`, `*.nsp`, `*.xci` etc. as a belt-and-braces layer (the guard is the real
  check).

## Slices by round

| Round | Slice |
|---|---|
| 1 | Content guard (above). Emulator source check: confirm Ryujinx sources in `emulators.json` still answer; find an official Dolphin Windows source the menu can install from (R-DOLPHINSRC) and add a `release` entry if one exists; update README line 21. |
| 2 | ffmpeg detection and optional download on Windows (sources in config, R-FFMPEG); Fix-it checks: ffmpeg present, GPU decode/encode detected. |
| 3 | Package `emu-netd` (`scripts/build-netd.js`, `extraResources`); Fix-it: netd running, relay reachable, path type to each device (direct/relay), clock skew warning, keys/firmware checks from S7; retire the legacy key share (`library.js`) after S6 passes; remove S0's legacy `config.json` mirror once the owner agrees. |
| 4 | Sunshine install/check (S8); mobile build notes. |
| 5 | Auto-update for packaged builds with `electron-updater` from GitHub Releases (AppImage and NSIS; portable cannot self-update), signed update metadata, rollback to previous version on failed start, never update while a game runs; full Fix-it screen with "Copy report" (paths under home replaced by `~`, no keys, no device keys); one-click setup flow (emulators, ViGEmBus check on Windows, ffmpeg, Sunshine when streaming is on). |

## Data shapes

```ts
type FixCheck = {
  id: string; title: string; status: 'ok' | 'warn' | 'fail' | 'unknown';
  message: string; fix?: { label: string; action: string };   // action = API route to call
};
type GuardHit = { file: string; rule: 'name' | 'content' | 'size'; message: string };
```

## Files to touch

`scripts/content-guard.js` (new), `scripts/content-guard.allow` (new), `.githooks/pre-commit` (new),
`test/content-guard.test.js` (new), `package.json` (`guard` script; later `electron-updater` dependency and `publish`
config), `scripts/build.js`, `scripts/after-pack.js`, `.gitignore`, `emulators.json` (sources), `ui/lib/updater.js`
(packaged path in Round 5), `ui/lib/fixit.js` (new, Round 2+), `ui/server.js` (`/api/fixit`), `ui/index.html`
(Fix-it screen), `README.md`.

## Acceptance checks

- `test/content-guard.test.js`: a temp repo with a file named `prod.keys` fails; a file `notes.txt` containing a
  generated `header_key = <32 random hex>` line fails and the output does not contain the hex; a 2 MB `.mkv` fails; the
  real repo passes; an allow-listed path passes.
- `npm run guard` exits 0 on a clean checkout and 1 after `touch prod.keys && git add prod.keys` (undo afterwards).
- `npm run build` fails when a game file is placed under `ui/` (try with a 1-byte `ui/test.nsp`, then delete it).
- Later slices: each Fix-it check has a unit test with injected probes; by hand: a clean Windows machine goes from
  installer to a working menu; an update installs without touching a repo and never during a game.

## Risks

- Windows code signing costs money; unsigned builds show SmartScreen warnings. Fine for the owner's devices.
- Emulator download sources move; keep them in config.
- A guard that is too strict blocks legitimate test fixtures: generate fixtures at run time instead of allow-listing.
