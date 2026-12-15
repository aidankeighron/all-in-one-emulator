# Handoff checklist

The resume point for any session. Read [README.md](README.md) once, then work down this list. Each spec is
self-contained; S0 and S1 include the current behaviour of the code they change.

## Rules

- Tick a box (`[x]`) as soon as its item is finished and verified, and write one line under it if anything was
  surprising (test counts, a manual check result, a deviation from the spec).
- **Commit once per system** (more often is fine), message `S<n>: <what>`, ending with the attribution lines the
  session asks for. Do not push unless the owner asks.
- Steps marked **[opus]** go to an Opus subagent with: the spec file, the step number, the files involved, what has been
  tried, and "done" = the spec's acceptance checks. Ask for a reply of about 12 lines. Verify its result before ticking.
- Never commit key files, firmware, games, movies, `node_modules`, `ui/bin`, `dist`, or `cloud-token.txt`.
- Keep every existing test passing. If a spec says an existing test must stay unmodified, do not edit it to make it pass.
- If something in a spec turns out to be wrong about the code, fix the spec in the same commit and say so here.

## Verify commands (from `package.json`)

| What | Command |
|---|---|
| Install dependencies | `npm ci` |
| All Node tests | `npm test` (= `node --test test/*.test.js`) |
| One test file | `node --test test/<name>.test.js` |
| Menu server without Electron | `npm run server` then open `http://localhost:3000` |
| App | `npm start` |
| Controller daemon build | `npm run build:daemon` (Rust toolchain needed) |
| Daemon tests | `cd daemon && cargo test` |
| Release checks (after S13 step 1) | `npm run release:check -- --tag v<version>` |
| Linux release build without publishing (S13) | `node scripts/build.js linux --publish never` |
| New Rust crates (Round 3+) | `cargo test --workspace` at the repo root (workspace added in S5) |

## Do not touch (unless the spec for the current step says so)

- `daemon/` (until S9 adds remote pad commands), `ui/lib/hotkey.js`, `ui/lib/mappings.js`, `ui/lib/saves/*`,
  `ui/lib/inputconfig*.js`, `ui/lib/virtualpad.js`, `ui/lib/bluetooth.js`, `ui/lib/wiimote*.js`.
- The 127.0.0.1-only binding and `allowed(req)` in `ui/server.js`.
- Game file names and the `title`/`console` of games (save slots depend on them).
- `ui/lib/library.js`: retired in Round 3 (UI hidden); remove the code in Round 5.
- `plans/console-platform/reference/*` (historical).

## Step 0 (before Round 1)

- [x] `npm ci && npm test`; record pass/fail counts here: `280 passed, 2 failed` (list failing files, do not fix
      unrelated ones).
      Pre-existing failures (daemon-related, left alone): `createDaemonBridge uses daemon state and forwards commands when daemon is connected` and `daemon endpoints expose slot status, assign, swap, joycon-mode, and auto-assign via mocked virtualpad daemon`.
- [x] `git status` clean apart from `plans/`.

## Round 1: S0, S1, S2

S0 [Library core](S0-library-core.md)
- [x] S0.1 baseline noted (280 pass / 2 fail, see Step 0)
- [x] S0.2 `ui/lib/jsonstore.js` + `test/jsonstore.test.js`
- [x] S0.3 `ui/lib/contenthash.js`, `ui/lib/hashworker.js` + `test/contenthash.test.js`
- [x] S0.4 `ui/lib/items.js` + `test/items.test.js`
      `refresh()` is async with a bounded inline quick-key for move detection (spec corrected, see S0 'As built').
- [x] S0.5 `ui/lib/itemstate.js` + `test/itemstate.test.js`
- [x] S0.6 server wiring + `test/server-items.test.js`; `test/server-settings.test.js` passes unmodified
- [x] S0.7 full `npm test` green (same pre-existing failures only); manual: covers not re-downloaded, marks kept
      302 tests: 300 pass, 2 fail (same 2 as Step 0). Manual cover/marks check on a real library still to do by hand.
- [x] S0.8 commit `S0: ...`

S1 [Categories and navigation](S1-categories-navigation.md)
- [x] S1.1 `ui/lib/categories.js` + `test/categories.test.js`
- [x] S1.2 `emulators.json` `categories` arrays
- [x] S1.3 server: `categories` in `/api/games`, `GET /api/categories` + `test/server-categories.test.js`
- [x] S1.4 `ui/assets/nav.js` + `test/nav.test.js`
- [x] S1.5 `ui/index.html` data side (per-category pages, header pill, memory)
- [x] S1.6 `ui/index.html` input side (LT/RT edges, `category` zone, keyboard `[`/`]`)
      Triggers use `Nav.triggerEdges` each frame; a pull over an overlay is dropped. Pill is an invisible `<select>` under a styled span.
- [x] S1.7 README controller section
      README step 1 was wrong (X opens Settings); it now says to use the gear. No keyboard `S` handler exists, and the README never promised one.
- [~] S1.8 `npm test` green + manual checks 1-10 from the spec (write results below)
      `npm test` part done: 312 tests, 310 pass, 2 fail (same 2 as Step 0). Browser-driven results (headless Chromium, fake standard pad) are in the S1 spec 'As built'. **Still for the owner:** checks 9 and 10 and real pads (see the report).
- [x] S1.9 commit `S1: ...`

S2 [Local importer](S2-local-importer.md)
- [x] S2.1 export `roms.js` helpers
- [x] S2.2 `importer/classify.js` + tests
- [x] S2.3 **[opus]** `importer/journal.js`, `importer/safemove.js` + safemove and recovery tests
- [x] S2.4 `importer/index.js`
- [x] S2.5 `fsbrowse.js` + `/api/import/*`, `/api/fs/list` + tests
- [x] S2.6 review screen, folder browser, recent imports (controller-only)
- [x] S2.7 media folder setting
- [x] S2.8 README. **Owner still to do:** cross-volume 4+ GB move from USB, kill mid-copy, controller-only run
- [x] S2.9 commit `S2: ...`

      Built 2026-12-09: 361 tests, all pass. Deviations: archives are unpacked and moved when Start is pressed (contents not listed as separate review rows);
      X sends a row to trash; title editing is on RT / E (added 2026-12-10, see S2 'As built'; the screen was driven in headless Chromium). **Still for the owner (S2.8):** cross-volume move of a 4+ GB game from a USB stick,
      kill the app mid-copy and restart, and a controller-only run of the import screen.

## Round 1b: S13 release, install, update

S13 [Release, install and update](S13-release-install-update.md). Ask the owner the spec's 3 open questions first
(none blocks steps 1-4). The emulator source check from the cancelled S11 slice 1 is now S13 step 7.
- [x] S13.1 `scripts/release-check.js` + `test/release-check.test.js`, `release:check` script
- [x] S13.2 daemon-bridge tests: already pass (nothing to fix); `npm test` 0 failures
- [x] S13.3 ci.yml: dropped (owner: no tests in GitHub Actions)
- [x] S13.4 **[opus]** `.github/workflows/release.yml`, `package.json` `publish` + AppImage artifact name; local
      `node scripts/build.js linux --publish never` check
- [x] S13.5 **[opus]** `ui/lib/packagedupdater.js` + tests, `electron-updater` dependency, wiring in `electron/main.js`
      and `ui/server.js`
- [x] S13.6 Software update card in `ui/index.html`, README bullet
- [x] S13.7 first-run setup (`ui/lib/setup.js`, routes, screen, Linux AppImage install, kiosk path), emulator source check
- [x] S13.8 older-version safety check for `schemaVersion` stores
- [x] S13.9 README Install + Releasing sections
- [x] S13.10 commit `S13: ...`
      Built 2026-12-10, 395 tests, 0 failures. Owner checks below were NOT done (cannot be in the container).
- [ ] Owner checks 1-7 from the spec (dry run, first real tag, Windows and Linux install, second tag updates both).
      **Cannot be done in the cloud container.**

## Round 2: S4, S3 (+ S11 slice 2)

- [x] Research R-FFMPEG, R-HDR, R-TMDB -> `research.md`
- [x] S4 [Video compatibility](S4-video-compat-pipeline.md) steps 1-5 (step 3 **[opus]**); commit
- [x] S3 [Player and series](S3-movie-player-series.md) steps 1-7; commit
- [x] S11 slice 2: ffmpeg detection/download, Fix-it video checks; commit

## Round 3: S5, S6, S7 (+ S11 slice 3)

Execution plan: [`plans/round3/`](../round3/HANDOFF.md) (planned 2026-12-11).

- [x] Research R-IROH, R-PAKE, R-QRLIB, R-SAFESTORAGE, R-RYUFW, R-RYULOG -> `research.md` **[opus]**
      Done by the round 3 planner; API-name re-checks are listed in `plans/round3/R0-research.md`.
- [ ] Ask the owner README Q3 (relays) and Q5 (auto-send keys) if not answered yet
- [x] S5 [Identity and pairing](S5-device-identity-pairing.md) steps 1-8 (**[opus]** except UI); commit
- [x] S6 [Device network](S6-device-network.md) steps 1-8 (**[opus]** core, sonnet UI); commit
- [x] S7 [Keys and firmware vault](S7-keys-firmware-vault.md) steps 1-5; commit
- [x] S11 slice 3: package netd, network/keys Fix-it checks, retire legacy share, remove S0 config mirror (owner OK); commit

## Round 4: S8, S9 (+ S11 slice 4)

- [x] Owner answers README Q1 (platform) and Q2 (Wii games on phone): answered 2026-12-15, Android only, Dolphin on Android; Q4: Tailscale is not "home" for streaming
- [x] Research R-SUNSHINE, R-MOBILE, R-DOLPHIN-ANDROID (R-IOS-BG dropped: Android only) -> `research.md` Round 4: Sunshine LAN-only via upnp off + web UI `pc` + `bind_address` + firewall (its "lan" includes 100.64/10); Kotlin+Compose over UniFFI with an emu-netd lib split, UIDT downloads, targetSdk 37 `ACCESS_LOCAL_NETWORK`; Dolphin via explicit intent to MainActivity with a content URI + read grant; 4 owner questions
- [ ] S8 [LAN streaming](S8-lan-streaming.md); commit
- [ ] S9 [Native mobile app](S9-native-mobile-app.md) (**[opus]** core/FFI/service/daemon input); commit
- [ ] S11 slice 4: Sunshine install/check, mobile build notes; commit

## Round 5: S10, S11, S12

- [ ] S10 [Console mode](S10-console-mode.md) steps 1-5; commit
- [ ] S11 slice 5: full Fix-it, Copy report; commit (packaged auto-update and one-click setup moved to S13, Round 1b)
- [ ] S12 [Headless node](S12-headless-node.md); commit

## Notes from sessions

(append dated lines here)
