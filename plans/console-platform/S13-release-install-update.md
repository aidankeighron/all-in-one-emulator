# S13 Release, install and update

Status: built 2026-12-10 except the owner checks. Round 1b (right after Round 1, before Round 2). Builder: [sonnet], with the steps marked [opus].
Depends on: nothing new (uses the existing electron-builder config, `scripts/build.js`, `scripts/build-daemon.js`).
Planned 2026-12-09. Takes over "packaged auto-update" and "one-click setup" from S11 slice 5 (see DECISIONS.md).

## Owner decisions (2026-12-09, supersede anything below that says otherwise)

- **No tests in GitHub Actions.** The release workflow only builds and publishes. Delete the planned `.github/workflows/ci.yml`
  and drop `npm test` / `cargo test` from the `prepare` job (keep only the cheap tag-versus-`package.json` check). Tests are run
  by hand before tagging. Open question 2 below is therefore answered: no, tests do not block a release.
- **The app checks for updates on every start** (not just once an hour), downloads in the background when nothing is
  running, and installs only when the owner presses Update. The owner decides by hand when to publish a release; nothing
  is released on a normal push.

## Open questions for the owner (recommended answer first; none blocks steps 1-4)

1. **Where does the Linux AppImage live once installed?** Recommended: on first start from a downloaded AppImage the
   setup screen offers **Install**, which copies it to `~/Applications/Emulator-Menu.AppImage` (no version in the name)
   and adds a menu entry. Updates then replace that one file in place, so kiosk mode and the menu entry keep working.
   Or: keep running the AppImage from wherever you saved it (updates then rename the file each version, see D5).
2. **Should a failing test block a release?** Recommended: **yes**. The release workflow runs `npm test` and
   `cargo test` on Linux and stops on any failure. The two daemon tests that fail today (HANDOFF Step 0) must be fixed or
   explained first (step 2). Or: run tests but publish anyway for now.
3. **How automatic should updates be?** Recommended: the app **checks by itself** (on start and when Settings ->
   System opens, at most once an hour), **downloads in the background** when nothing is running, and **installs only
   when you press Update** (never during a game, never on quit by itself). Or: download only when you press Update.

## Goal

- Pushing a version tag (`v1.4.0`) on GitHub builds the Windows installer, the Windows portable program and the Linux
  AppImage, each with the Rust controller daemon inside (`resources/bin`), and publishes them as one GitHub Release of
  `aidankeighron/all-in-one-emulator`.
- A new user downloads the installer (Windows) or the AppImage (Linux) from the Release page, runs it once, and a short
  first-run setup gets the menu working (one-click setup).
- An installed copy finds newer Releases, downloads them and installs them from inside the app (Settings -> System ->
  Software update), then starts again on the new version.
- The owner cuts releases by hand: raise the version, commit, tag, push the tag. Nothing is released on a normal push.
- A git checkout (`npm start`, kiosk mode from a checkout) keeps today's git-pull updater unchanged.

## Current state (verified in code 2026-12-09)

- `package.json`: version `1.3.1`; `repository` = `https://github.com/aidankeighron/all-in-one-emulator.git`;
  `license` `UNLICENSED`. electron `^44.9.0`, electron-builder `^26.15.3` (dev). **No `electron-updater`**, **no
  `build.publish`**. Targets: Linux `AppImage`; Windows `nsis` (`oneClick: true`, `perMachine: false`, desktop + Start
  menu shortcuts, `runAfterFinish`, `deleteAppDataOnUninstall: false`, artifact `Emulator-Menu-Setup-${version}.${ext}`)
  and `portable` (`Emulator-Menu-Portable-${version}.${ext}`). AppImage artifact name is electron-builder's default
  (`Emulator Menu-<version>.AppImage`, per README). `extraResources` copies `ui/bin` to `bin`; `ui/bin` is git-ignored.
- `scripts/build.js`: `plan(argv, platform)` builds `--win nsis portable` or `--linux AppImage` and **passes extra
  words on to electron-builder** (so `--publish always` can be added without code changes). It writes
  `ui/build-info.json` first (`ui/lib/build-info.js`: version from `package.json`, build number =
  max(`git rev-list --count HEAD`, previous + 1), date, short commit).
- `scripts/build-daemon.js`: `cargo build --release` in `daemon/`, copies `virtualpad-daemon(.exe)` to `ui/bin/`; on
  Windows pins `CMAKE_GENERATOR=Visual Studio 17 2022` unless set. `daemon/Cargo.toml`: `sdl2` with `bundled` +
  `static-link` (needs cmake and a C compiler), Linux `uinput` (pulls `libudev-sys`, needs `libudev-dev` + pkg-config),
  Windows `vigem-client`. `ui/lib/daemon-lifecycle.js` finds the binary in `process.resourcesPath/bin` when packaged.
- `scripts/after-pack.js`: Linux only, renames the Electron binary to `<name>.bin` and puts a bash wrapper in its place
  that adds `--no-sandbox`.
- `ui/lib/updater.js`: git checkout only (fetch, `pull --ff-only`, `npm install` when dependency files changed). It
  refuses the AppImage (`env.APPIMAGE`) and any folder without `.git` (so the NSIS and portable builds cannot update).
  Covered by `test/updater.test.js`.
- `ui/server.js` lines ~871-947: `GET /api/system/update`, `POST /api/system/update/check`, `POST /api/system/update`
  (409 while a game runs or launches, or another system job runs; then calls `restartHook`, which is
  `electron/main.js` `restartApp()`: stops the daemon, then `app.relaunch()` + `app.exit(0)`, or only exits under the
  kiosk launcher `EMULATOR_MENU_KIOSK=1`). The server runs **inside the Electron main process** (`main.js` requires
  `ui/server`), so main can hand it an updater object.
- `ui/lib/system.js` `appCommand()`: kiosk mode starts `$APPIMAGE --fullscreen` (the AppImage path at the time kiosk
  mode was turned on) or Electron + checkout. A changed AppImage path breaks kiosk mode.
- `ui/lib/config.js`: packaged builds (`app.asar` or `APPIMAGE`) default ROMs to `~/ROMs`; settings live in the user
  config dir, not the install dir, so reinstalling keeps them. `ui/lib/jsonstore.js` `readVersioned()` already reports
  `newer: true` for a file with a higher `schemaVersion` (matters for going back to an older version).
- No `.github/` folder, no workflows, no Releases on GitHub yet (checked: `gh api .../releases` returned 0). The repo is
  **public** (default branch `master`), so the app can read Releases without a token.
- No ViGEmBus check exists (only comments mention it). No first-run setup screen exists. Emulator installs:
  `ui/lib/emulatorinstall.js` (Windows, `emulators.json` `windows.release`; Dolphin has no `release` entry), Flatpak on
  Linux.
- README "Build a program you can pin" section holds the **version rules**: `major.minor.patch` in `package.json`,
  raised *before* building (patch = fixes, minor = features, major = how the menu works as a whole). README says not to
  run tests on Windows (they are Linux-only).
- Tests: HANDOFF Step 0 baseline has **2 failing daemon-bridge tests** (`createDaemonBridge ...`, `daemon endpoints ...`).

## Decisions and why

| # | Decision | Why |
|---|---|---|
| D1 | **Use `electron-updater`** (GitHub provider) for NSIS and AppImage, not a hand-rolled updater. | It is the updater electron-builder's `latest.yml` / `latest-linux.yml` and `.blockmap` files are made for: version compare, sha512 check of the download, differential download, silent NSIS install, AppImage replace and relaunch. A hand-rolled one would redo all of that and get the Windows file-lock and relaunch cases wrong. Cost: one runtime dependency. |
| D2 | **Portable build does not self-update.** The app shows "Version X is out" with a button that opens the Release page. | electron-updater has no portable target. The portable exe is for trying it without installing. Detect with `PORTABLE_EXECUTABLE_DIR` (set by electron-builder's portable launcher). |
| D3 | **Git checkouts keep `ui/lib/updater.js` as it is.** A new `ui/lib/packagedupdater.js` serves packaged builds; the server picks one by install kind. | Kiosk machines run from a checkout today; nothing changes for them. `test/updater.test.js` stays unmodified. |
| D4 | **Unsigned builds.** No code-signing certificate. electron-updater's Windows signature check is off when no `publisherName` is set; integrity comes from the sha512 in `latest.yml`, and trust comes from GitHub (HTTPS, the owner's account). | Personal project; a certificate costs money yearly. Consequences: the **first** install shows SmartScreen "Windows protected your PC" (More info -> Run anyway), and Chrome/Edge may warn on download. Updates fetched by the app itself normally do not get the download mark that triggers SmartScreen (verify on the first real update). Anyone with push access to the repo's Releases can ship an update: protect the GitHub account with 2FA. macOS: not built, not planned. |
| D5 | **Linux: the AppImage is installed to one stable path with no version in the file name** (`~/Applications/Emulator-Menu.AppImage`) by the first-run setup, plus a `.desktop` entry. | electron-updater's AppImage updater (verified in 6.8.11 `AppImageUpdater.js` `doInstall`, step 5) first **deletes** `$APPIMAGE`, then moves the download onto `$APPIMAGE` when the current file name has no `x.y.z` in it (or has the same name as the download); otherwise it moves it to the new versioned name in the same folder and emits `appimage-filename-updated`. So the `.previous` backup (D10) must be a copy, not a rename. A changing path breaks the kiosk launcher and menu entries. As a second layer, handle `appimage-filename-updated` by rewriting the kiosk launcher command (`system.js`). Published AppImage keeps a versioned name (`Emulator-Menu-${version}.AppImage`) so downloads are clear, per the README version rule. |
| D6 | **Release flow = tag `v<package.json version>`.** The owner raises `version` per the README table, commits, then `git tag v1.4.0 && git push origin v1.4.0`. The workflow fails if the tag and `package.json` differ, if the version is not `x.y.z`, or if it is not higher than the latest published Release. Pre-release versions (`1.4.0-beta.1`) are rejected for now. | One source of truth (package.json, as the README already says). A mismatch would make `latest.yml` advertise a version that never installs, or loop updates. No beta channel until asked for. |
| D7 | **CI builds the daemon on each OS** (`npm run build:daemon`) before electron-builder, and the workflow fails if `ui/bin/virtualpad-daemon` (`.exe` on Windows) is missing. Runners pinned: `ubuntu-22.04` (older glibc, so the AppImage and the dynamically linked daemon run on more distros; apt `libudev-dev pkg-config cmake`) and `windows-2022` (has VS 2022, which matches the `CMAKE_GENERATOR` pin in `build-daemon.js`). Rust stable via `dtolnay/rust-toolchain`, cache via `Swatinem/rust-cache` (`workspaces: daemon`). Node 22, `npm ci`, `fetch-depth: 0` (build number uses the commit count). | Cross-compiling SDL2 + ViGEm is not worth it; native runners are free for public repos. electron-builder silently packing an empty `bin` would ship a menu without controllers. |
| D8 | **One release, three jobs, published last.** Job `prepare` (Linux): version checks, `npm test`, `cargo test`, then `gh release create v<x> --draft --verify-tag`. Jobs `build-linux` and `build-windows` (need `prepare`): `node scripts/build.js <os> --publish always` with `GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`, `build.publish.releaseType: draft`, uploading into that draft. Job `publish` (needs both): `gh release edit v<x> --draft=false --latest`. Workflow `permissions: contents: write`. | Users and installed apps never see a half-made release (apps ignore drafts). Creating the draft first avoids two parallel electron-builder jobs racing to create duplicate releases. Uses only `GITHUB_TOKEN`; no secrets to set up. |
| D9 | **Never update during a game.** No `autoInstallOnAppQuit`. Install only from the Update button, refused (409) while a game runs, launches, or another system job runs, exactly like today's route. Before `quitAndInstall`, stop the daemon (`daemonLifecycle.stop()`), because a running `virtualpad-daemon.exe` would block the NSIS installer from replacing it. | Same rule as today. File locks are the usual way Windows updates fail. |
| D10 | **Rollback = roll forward, plus a manual way back.** No automatic rollback. If a release is bad: the owner turns it back into a draft (installed apps stop seeing it) and tags a fixed patch version. A user who must go back downloads the older installer/AppImage from the Releases page and runs it (old Releases are never deleted). On Linux, before replacing the AppImage, the updater keeps a copy as `Emulator-Menu.AppImage.previous`; the README says how to swap it back. Data: newer files carry a higher `schemaVersion`; an older version that sees `newer: true` (`jsonstore.readVersioned`) must not overwrite them (check this holds for every store at step 8). | electron-updater has no rollback; NSIS replaces the install folder. A start-up watchdog cannot help when the new version does not start at all. This keeps the way back simple and documented. |
| D11 | **Update checks use the public GitHub feed** (`releases.atom` + `latest*.yml` downloads, no API token). Check on every start (after 5 s), when Settings -> System opens, and every hour while the menu stays open (owner decision; no throttle on start). Downloads only when no game runs; paused downloads resume on the next check. | Public repo, no rate-limit problems at this frequency, no token in the app. |
| D12 | **One-click setup** = the NSIS one-click installer (already configured) plus a **first-run setup screen** in the menu: ROMs folder created, controller daemon running, emulators (Install buttons reuse the existing installers), ViGEmBus present on Windows (`sc query ViGEmBus`; if missing, a button opens the official ViGEmBus release page, never bundled), Linux: Flatpak present, AppImage installed to the stable path (D5). Shown once (`config.setupDone`), reachable later from Settings. Later rounds add their item (ffmpeg in S11 slice 2, Sunshine in slice 4). The emulator source check from the cancelled S11 slice 1 moves here. | Matches the owner's "one-click setup on first install"; the menu already knows how to install emulators, it only lacks a guided first run. |

## Files to touch

| File | Change |
|---|---|
| `.github/workflows/release.yml` (new) | Tag-triggered release (D6-D8). `on: push: tags: ['v*.*.*']`, plus `workflow_dispatch` with a `dry_run` input that builds without publishing (`--publish never`, artifacts uploaded with `actions/upload-artifact`). |
| `.github/workflows/ci.yml` (new, small) | On push/PR to `master`: Linux `npm ci && npm test`, `cd daemon && cargo test`. Same test steps as `prepare`. |
| `scripts/release-check.js` (new) + `test/release-check.test.js` (new) | Pure functions: `checkTag(tag, pkgVersion)`, `isHigher(version, latestPublished)`, `daemonPresent(platform, root)`; CLI used by the workflow. |
| `package.json` | `dependencies.electron-updater` (runtime, so it is packed); `build.publish: [{ provider: 'github', owner: 'aidankeighron', repo: 'all-in-one-emulator', releaseType: 'draft' }]`; `build.appImage.artifactName: 'Emulator-Menu-${version}.${ext}'`; script `release:check`. Keep `nsis`/`portable` as they are. |
| `ui/lib/packagedupdater.js` (new) + `test/packagedupdater.test.js` (new) | Wraps an injected `autoUpdater`; `kind()` = `nsis` / `appimage` / `portable` / `git` / `dev`; `status()`, `check()`, `download()`, `install()`; same result shape as `updater.js` plus `available`, `latest`, `notes`, `progress`, `releaseUrl`. Keeps the AppImage `.previous` copy (D10). |
| `electron/main.js` | When `app.isPackaged`: build the packaged updater with `require('electron-updater').autoUpdater` (`autoDownload` per Q3, `autoInstallOnAppQuit = false`, `allowPrerelease = false`, `allowDowngrade = false`), pass it to `server.start({ ..., packagedUpdater })`; `installUpdate()` stops the daemon then `quitAndInstall(true, true)`. Handle `appimage-filename-updated` (D5). |
| `ui/server.js` | Update routes pick the packaged updater when given, else the git one; new `POST /api/system/update/download`; same 409 rules. Setup routes `GET /api/setup`, `POST /api/setup/<step>`. Do not touch `allowed(req)` or the 127.0.0.1 binding. |
| `ui/lib/setup.js` (new) + `test/setup.test.js` (new) | First-run checklist with injected probes (D12), `FixCheck`-shaped items (S11 data shape). |
| `ui/lib/system.js` | `installAppImage({ from, to })` (copy, chmod, `.desktop` entry under `~/.local/share/applications`), and a way to rewrite the kiosk launcher command when the AppImage path changes. |
| `ui/index.html` | Software update card: version, "Version X is out", release notes, download progress, Update button; portable: "Open download page". First-run setup screen (controller-only, same style as other overlays). |
| `emulators.json`, README line ~21 | Emulator source check (moved from cancelled S11 slice 1). |
| `README.md` | New "Install" section (download from Releases, SmartScreen note, Linux install step); "Releasing" section for the owner (bump, commit, tag, push; how to pull a bad release); update the "Software update" bullet. |

Do not touch: `ui/lib/updater.js` behaviour and `test/updater.test.js`, `daemon/` source, `scripts/after-pack.js`
(unless the AppImage update proves it must change; then say so in HANDOFF), the do-not-touch list in HANDOFF.

## Steps

1. **[sonnet] Release checks.** `scripts/release-check.js` + tests: tag `v1.4.0` vs `package.json` `1.4.0` passes;
   `v1.4` / `1.4.0` / `v1.4.0-beta.1` / mismatch fail with a plain message; `isHigher` compares numerically
   (`1.10.0 > 1.9.0`); `daemonPresent('win32')` looks for `ui/bin/virtualpad-daemon.exe`. `npm run release:check -- --tag v1.4.0`.
2. **[opus] Make the test suite releasable.** Find the cause of the 2 failing daemon-bridge tests from Step 0 and fix the
   code or the test's environment assumption (do not just delete them). If they cannot pass on a CI runner (no uinput,
   no daemon), skip them there with a stated reason. Done = `npm test` passes on Linux with 0 failures, and `cargo test`
   passes in `daemon/`.
3. **[sonnet] CI workflow** `.github/workflows/ci.yml` (D7 setup steps, tests only). Validate YAML with
   `npx --yes @action-validator/cli` or `actionlint` if available; otherwise note that it was not validated.
4. **[opus] Release workflow** `.github/workflows/release.yml` per D6-D8, plus `package.json` `publish` and
   `appImage.artifactName`. Includes the `dry_run` dispatch path. Check locally what can be checked: `node
   scripts/build.js linux --publish never` in this container produces `dist/Emulator-Menu-<v>.AppImage` and
   `dist/latest-linux.yml` (needs Rust + `libudev-dev` for the daemon step; if missing, say so).
5. **[opus] Packaged updater core.** `ui/lib/packagedupdater.js` + tests with a fake `autoUpdater` (EventEmitter):
   kind detection (`APPIMAGE`, `PORTABLE_EXECUTABLE_DIR`, `app.isPackaged`, `.git`), check -> available/latest/notes,
   download progress, install refused while busy, `.previous` copy made before AppImage install, portable never calls
   download. Wire into `electron/main.js` and `ui/server.js` (D3, D9, D11). Read the installed electron-updater source to
   confirm D5's in-place rule and the NSIS silent-install arguments before relying on them; correct this spec if wrong.
6. **[sonnet] Update UI** in `ui/index.html` (Software update card for all kinds, controller and mouse) and README
   "Software update" bullet.
7. **[sonnet] First-run setup** `ui/lib/setup.js` + routes + screen (D12), Linux AppImage install to the stable path
   (`system.js`), kiosk launcher path rewrite. Emulator source check: confirm Ryujinx sources in `emulators.json`
   still answer; look for an official Dolphin Windows download the menu can install from (R-DOLPHINSRC) and add a
   `release` entry only if one exists; update README line ~21.
8. **[sonnet] Older-version safety check**: list every store using `schemaVersion` and confirm an older build that reads
   `newer: true` does not overwrite the file; add a test where missing. Record the result here under "As built".
9. **[sonnet] README** Install + Releasing sections (D4 SmartScreen text, D6 tag steps, D10 bad-release steps).
10. **[sonnet] Commit** `S13: release workflow, packaged updater, first-run setup` (more commits are fine).

## Acceptance checks

Automated (this container):
- `node --test test/release-check.test.js test/packagedupdater.test.js test/setup.test.js` pass; full `npm test` has
  0 failures (after step 2); `test/updater.test.js` passes unmodified.
- `node scripts/build.js linux --publish never` builds an AppImage named `Emulator-Menu-<version>.AppImage`, a
  `latest-linux.yml` whose `version` equals `package.json`, and the AppImage contains `resources/bin/virtualpad-daemon`
  (check with `--appimage-extract` into a scratch folder).
- `npm run release:check -- --tag v9.9.9` fails (mismatch); with the matching tag it passes.
- Workflow YAML validates (or the step notes why it could not be validated).

By the owner (cannot be done in this cloud container: no push of tags, no Windows, no real GitHub Release, no desktop):
1. Push the workflows, then run **Release -> Run workflow** with `dry_run` on `master`: both build jobs pass and the
   artifacts contain the Setup exe, portable exe, AppImage, `latest.yml`, `latest-linux.yml`, `.blockmap` files.
2. Cut the **first real tag** (current version, e.g. `v1.3.1` if not yet released, else raise it): a draft appears,
   then becomes a published Release with all files; nothing is public while a job is still running.
3. Windows, clean user: download the Setup exe; SmartScreen warning appears (expected, D4); one click installs, the menu
   starts, first-run setup shows; controllers work (daemon from `resources\bin`).
4. Linux: download the AppImage, run it, press Install in setup: `~/Applications/Emulator-Menu.AppImage` and a menu
   entry exist; turn kiosk mode on from that copy.
5. Raise the patch version, tag again. On both machines: the app says the new version is out, downloads it, Update
   installs it and the menu comes back on the new version (kiosk mode comes back full screen on Linux), settings and
   marks kept. Check that Update is refused while a game runs.
6. Portable exe: shows "Version X is out" and opens the Release page; it does not try to install.
7. Bad-release drill (optional): turn the newest Release back into a draft; installed apps stop offering it.

## Risks

- **SmartScreen / browser warnings** on unsigned installers (D4); reputation builds per file hash, so every version
  warns again. Acceptable for the owner's devices; documented in README.
- **AppImage path changes** break kiosk mode (D5 mitigates; verify on step 5 of the owner checks).
- **glibc / libudev**: an AppImage built on Ubuntu 22.04 does not run on distros older than 22.04; the daemon links
  `libudev.so.1` dynamically (present on all desktop distros).
- **GitHub account compromise** = malicious update to every install (D4). 2FA on the account; consider update-metadata
  signing later if the app is used by others.
- **Windows runner image changes** (VS version vs the pinned cmake generator): pinned `windows-2022`; revisit when
  GitHub retires it.
- **The first release is the riskiest**: there is no older packaged version to update from, so the in-app update path is
  only proven by the second tag (owner check 5).

## As built

(fill in per step)

- **Step 2**: nothing needed; `npm test` already passes 366/0 on Linux (the two Step 0 daemon-bridge failures no longer
  occur). Tests are not run in GitHub Actions (owner decision).
- **Step 3**: dropped (owner decision: no `ci.yml`).
- **Step 4** (2026-12-10): `.github/workflows/release.yml`. Jobs: `prepare` (ubuntu-22.04; on a publishing run only:
  `release-check.js --tag $GITHUB_REF_NAME [--latest <latest published>]`, then `gh release create --draft --verify-tag
  --generate-notes`, re-using an existing draft on a re-run and failing if the release is already published);
  `build` matrix -> `build-linux` (ubuntu-22.04, apt `libudev-dev pkg-config cmake`) and `build-win` (windows-2022):
  node 22 + npm cache, Rust stable, `Swatinem/rust-cache` (`daemon`), `npm ci`, `npm run build:daemon`,
  `release-check.js --platform <linux|win32>`, `node scripts/build.js <linux|win> --publish always|never`;
  `publish` (needs both): `gh release edit --draft=false --latest`. Publishing = tag push, or a manual run with
  `dry_run` off (must be started on a tag, else the tag check fails). Manual run with `dry_run` (default on): no checks,
  no release, `--publish never`, files uploaded as artifacts `release-linux` / `release-win`. `package.json` publish /
  `appImage.artifactName` were already in place. Checks: actionlint 1.7.12 clean; locally (after `apt-get install
  libudev-dev`) `npm run build:daemon` + `node scripts/build.js linux --publish never` gave
  `dist/Emulator-Menu-1.3.1.AppImage`, `dist/latest-linux.yml` `version: 1.3.1`, and the extracted AppImage holds
  `resources/bin/virtualpad-daemon`. The AppImage gets an embedded block map (no separate `.blockmap` file on Linux).
  Not testable here: the Windows job, real GitHub runs (draft/publish, `GITHUB_TOKEN` upload) - owner checks 1-2.

- **Step 5** (2026-12-10): `ui/lib/packagedupdater.js` + `test/packagedupdater.test.js` (16 tests, fake autoUpdater),
  `test/server-update.test.js` (4 route tests), `system.js` `followAppImage(file)` + a test in `test/system.test.js`.
  `ui/lib/updater.js` / `test/updater.test.js` untouched. `npm test`: 387 pass, 0 fail.
  - **electron-updater 6.8.11, read from source.** NSIS (`NsisUpdater.doInstall`): installer args are
    `--updated`, then `/S` when silent, `--force-run` when force-run-after, plus `--package-file=` for web installers;
    no signature check without `publisherName` (D4 holds). `quitAndInstall(isSilent, isForceRunAfter)` spawns the
    installer, then quits the app. AppImage: see corrected D5. With `isForceRunAfter=false` it runs the new file with
    `APPIMAGE_EXIT_AFTER_INSTALL=true`, and electron-builder's AppRun (`app-builder-lib/.../appImageUtil.js`) then exits
    without starting the app; with `true` it spawns the new file while this copy still holds the single-instance lock
    (race, the new copy could exit with code 3). Hence: AppImage installs with `quitAndInstall(true, false)` and the app is
    started again by `app.relaunch({ execPath: $APPIMAGE })`, which runs after this copy has exited.
  - **Behaviour.** electron-updater's own `autoDownload` is forced **off** and `autoInstallOnAppQuit`, `allowPrerelease`,
    `allowDowngrade` off; the module downloads by itself after a check when no game runs (owner: autoDownload on, never
    during a game). A download in progress is cancelled (CancellationToken) when a game launches (`server.js`
    `launchGame` calls `pause()`) or when the 5 s `tick()` sees a game; it starts again when the game ends or at the next
    check (electron-updater re-uses a fully downloaded file it already has; a cancelled one starts again). `main.js`
    (only when `app.isPackaged` and kind is nsis/appimage/portable): check 5 s after every start, then hourly;
    Settings -> System should call `POST /api/system/update/check` when it opens (UI, step 6). Install =
    `daemonLifecycle.stop()`, then NSIS `quitAndInstall(true, !kiosk)` / AppImage as above (under the kiosk launcher
    `EMULATOR_MENU_KIOSK=1` nothing is relaunched: the launcher starts the replaced file). AppImage: `$APPIMAGE` is copied
    to `$APPIMAGE.previous` right before install. `appimage-filename-updated` -> `server.followAppImage(file)` ->
    `system.followAppImage` rewrites the kiosk launcher (only when kiosk mode is on), and the relaunch path follows.
    Portable: `setFeedURL({ provider: 'github', owner, repo })` (no app-update.yml needed), check only; download/install
    refused.
  - **Routes** (`allowed(req)` and the 127.0.0.1 binding unchanged). `GET /api/system/update`, `POST
    /api/system/update/check` (same shape, after a fresh check), `POST /api/system/update/download` (new; 409
    `unsupported` for a git checkout or portable (with `releaseUrl`), `busy` while a game runs/launches or a system job
    runs, `nothing` when no newer version is known; else 200 + the GET shape), `POST /api/system/update` (409 `busy` as
    before; installed copy: 409 `unsupported` (portable, with `releaseUrl`) / `nothing`; else starts system job
    `kind: 'update'` = download if needed, then install; the app quits; progress in `GET /api/system` `job` as before).
  - **GET /api/system/update shape** (for step 6). Always: `supported` (bool), `kind` (`nsis` | `appimage` |
    `portable` | `git` | `dev`), `build` (build-info), `canRestart` (bool), `reason` (when `supported` is false).
    Git checkout (unchanged from updater.js): `version {sha, date, subject}`, `branch`, `upstream`, `dirty[]`; after a
    check also `checked`, `behind`, `ahead`, `changes[]`, `error?`. Installed copy (nsis/appimage/portable), all always
    present: `current` ("1.3.1"), `version {sha: null, date: null, subject: "Version 1.3.1"}`, `branch: null`,
    `upstream: "GitHub Releases"`, `dirty: []`, `checked` (a check has answered), `behind` (1 when available, else 0),
    `ahead: 0`, `changes[]` (first 8 lines of the notes), `phase` (`idle` | `checking` | `up-to-date` | `available` |
    `downloading` | `downloaded` | `installing` | `error`), `available` (bool), `latest` ("1.4.0" or null), `notes`
    (plain text, HTML stripped), `releaseDate`, `progress` (null or `{percent, transferred, total, bytesPerSecond}`),
    `downloaded` (bool), `pausedForGame` (bool), `canDownload`, `canInstall` (bool; always false for portable),
    `releaseUrl` (`https://github.com/aidankeighron/all-in-one-emulator/releases/tag/v<latest>`, or `/releases/latest`),
    `lastChecked` (ISO or null), `error` (only when the last check/download failed).
  - Not testable here: a real Windows NSIS update (file locks, `--force-run` relaunch), a real AppImage replace in place
    + relaunch, the kiosk launcher after an update, the portable feed without app-update.yml (owner checks 5-6).
- **Step 6** (2026-12-10): `ui/index.html` software update card handles installed copies (`renderPackagedUpdate`): Check,
  Download, Update, "Open download page" (portable), progress, release notes; polls while downloading. Rendered with fake
  API answers in headless Chromium for available / downloading / downloaded / up to date / portable.
- **Step 7** (2026-12-10): `ui/lib/setup.js` + `test/setup.test.js` + `test/server-setup.test.js`; routes `GET /api/setup`,
  `POST /api/setup/{roms,appimage,done}` (emulator Install buttons reuse `/api/emulators/<id>/install`); screen
  `ui/assets/setupui.js` (controller-only), shown once on a packaged first start (`config.setupDone`) and from Settings ->
  System. Deviation: `installAppImage` lives in `setup.js`, not `system.js` (the kiosk path follow is `system.followAppImage`,
  step 5). Emulator source check: the Ryujinx feed answers and has a `win_x64.zip` asset matching the `emulators.json` regex;
  Dolphin publishes `.7z` and no feed, so no `release` entry was added; README updated.
- **Step 8** (2026-12-10): stores with `schemaVersion`: `contenthash`, `itemstate`, `items` (already guarded), importer
  `watched.json` and `review.json` (**not guarded: fixed**). `test/older-version-safety.test.js` covers items and the
  importer (the importer test fails without the fix).
- **Step 9**: README "Install" and "Releasing (for the owner)" sections and the installed-copy "Software update" bullet.
- **Not tested in the cloud container (owner checks 1-7 above):** a real tag and Release, the Windows jobs and install,
  SmartScreen, AppImage replace-in-place and restart, kiosk after an update, portable feed, the Linux install button on a real desktop.
