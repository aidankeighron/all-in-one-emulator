# Round 3 plan: identity + pairing (S5), device network (S6), keys + firmware vault (S7), S11 slice 3

Planned 2026-12-11 by Opus on branch `claude/ecstatic-planck-s1pec4` (== `master`, Round 2 merged), from
`plans/console-platform/` (README, DECISIONS, HANDOFF Round 3, S5, S6, S7, S11) checked against the code. Work from
[HANDOFF.md](HANDOFF.md). This folder is the execution plan; the system specs in `plans/console-platform/` stay the
design record and get their "As built" notes.

## Goal

The owner's own devices trust each other and nobody else, with no account or server, and share the library:

1. Every install gets a device identity (Ed25519 + X25519). The first device starts "My devices"; others join by QR
   (scanned by a member) or by an 8-digit code (same LAN), confirmed with 6 matching digits on both screens.
2. Paired devices find each other at home and away (iroh: direct, else relay), list each other's games and movies,
   download from one or more of them (resumable, verified), and sync marks, last played and watch positions.
3. `prod.keys`, `title.keys` and firmware are imported from local files, kept in an encrypted vault, sent only to
   paired devices (sealed to that device), and installed into Ryujinx, with plain-language errors.
4. netd is packaged with the app, Fix-it gains network and keys checks, the old access-key share is retired once S6
   passes, and the S0 `config.json` mirror is removed only with the owner's OK.
5. One headless-Chromium drive of the pairing and device screens with two `npm run server` instances.

## Pieces (in order)

| # | Spec | Commit prefix | Builder |
|---|---|---|---|
| 0 | [R0-research.md](R0-research.md): R-IROH, R-PAKE, R-QRLIB, R-SAFESTORAGE, R-RYUFW, R-RYULOG | `Plan: ...` | done by the planner; builder re-checks API names |
| 1 | [P1-s5-identity-pairing.md](P1-s5-identity-pairing.md): S5 steps 1-8 | `S5: ...` | [opus] core/netd/review, [sonnet] Node + UI |
| 2 | [P2-s6-device-network.md](P2-s6-device-network.md): S6 steps 1-8 | `S6: ...` | [opus] transport/sync/transfer, [sonnet] queue + UI |
| 3 | [P3-s7-keys-vault.md](P3-s7-keys-vault.md): S7 steps 1-5 | `S7: ...` | [sonnet] keys.js + UI, [opus] vault |
| 4 | [P4-s11-slice3.md](P4-s11-slice3.md): package netd, Fix-it, retire legacy share, config mirror | `S11: ...` | [sonnet], [opus] release workflow |
| 5 | [P5-browser-drive.md](P5-browser-drive.md): two servers, headless Chromium, fake pad | prefix of files fixed | [sonnet] |

## Current state (verified in the code, 2026-12-11)

- `npm test` = `node --test test/*.test.js`, 75 test files, **488 pass** (caller's count after `npm ci`). Node 22,
  `cargo`/`rustc` 1.97, `/usr/bin/google-chrome` and global `playwright@1.63.0` in the container. crates.io is
  reachable; github.com and raw.githubusercontent.com are **blocked** by the proxy (403).
- No Rust workspace at the repo root. `daemon/` is a standalone crate (`virtualpad-daemon`, tokio, serde_json);
  `scripts/build-daemon.js` builds it into `ui/bin/`; `package.json` `build.extraResources` copies `ui/bin -> bin`;
  `.github/workflows/release.yml` builds the daemon (`npm run build:daemon`, `rust-cache` with `workspaces: daemon`).
  `.gitignore` has `/daemon/target` and `/ui/bin` but **not** `/target` (a root workspace would build there).
- `ui/lib/daemon-lifecycle.js` is the pattern for spawning/supervising a sidecar (binary lookup in `ui/bin`,
  `resourcesPath/bin`; ready line on stdout; stop with timeout then force kill).
- `ui/lib/library.js` (215 lines): plain-HTTP share on `0.0.0.0:<libPort>` with a 12-char key. `ui/server.js` lines
  ~190-245 (share server, `remoteIndex`, one `download`), ~1536-1600 (`/api/library/*`), ~1675 (remote tiles in
  `/api/games`). `config.getLibrary()` holds `libShare/libPort/libKey/libAddress/libRemoteKey`.
- `ui/server.js` (2,144 lines): `allowed(req)` at ~1529 (Host localhost/127.0.0.1; non-GET needs localhost Origin);
  `server.listen(port, '127.0.0.1')` in `start()` at ~2038; `start({ port, onGameState, onPause, onRestart,
  onActivity, onMediaPlaying, mediaPlayingMs, packagedUpdater })`; `isGameRunning()` exported; Fix-it is
  `fixitLib.createFixit({ checks: [...] })` at ~141 and `GET /api/fixit` at ~1994. Route modules follow the
  `ui/lib/media/routes.js` / `ui/lib/video/routes.js` pattern (`handle(req, res, route, url) -> bool`).
- `ui/lib/items.js`: records have `contentKey` (quick key, background) and `sha256` (full hash, from
  `createFullHashQueue`, often `null`). `ui/lib/itemstate.js`: marks/lastPlayed by item id, watch by content key;
  `setMark`/`recordPlayed` **mirror into `config.json`** (the "S0 config mirror"); `importLegacy` reads it once.
- `config.getCloud().deviceName` exists (default device name source). `platform.configDir()` honours
  `XDG_CONFIG_HOME` (Linux) / `APPDATA` (Windows), so two servers with different `HOME`/`XDG_CONFIG_HOME` and `PORT`
  are fully separate.
- `ui/lib/validate.js` checks `<ryujinx data root>/system/prod.keys` exists and is non-empty (`MISSING_KEYS`).
  `ui/lib/saves/adapters.js` `ryujinx().dataRoot()` gives the data root. `emulatorLogTail()` in `server.js` reads
  Ryujinx's log after an early exit.
- `electron/main.js` (323 lines): starts the daemon, then `server.start({...})`; no `safeStorage` use anywhere.
  `electron/preload.js` exposes `pickFolder`, `pickFile`, `openExternal`, `openPath`.
- `ui/index.html` (5,991 lines): Settings `TABS = ['games','general','mappings','library','movies','system']`;
  overlays as asset files with `{ open, pad(st), key(e) }` (`importui.js`, `setupui.js`, `playerui.js`);
  `askChoice` (z 80), `askPassword` (z 85). First-run setup is `ui/lib/setup.js` + `ui/assets/setupui.js`.

## Decisions for Round 3 (and why)

1. **Cargo workspace at the root** with `members = ["crates/emu-core", "crates/emu-netd"]` and
   **`exclude = ["daemon"]`** (without it, cargo inside `daemon/` finds the root manifest and fails). `Cargo.lock`
   committed, `/target` added to `.gitignore`. `daemon/` is not changed.
2. **emu-core has no networking and no tokio** (so S9 can wrap it with UniFFI): identity, canon, hlc, group, pair
   (state machine, QR text, SAS, SPAKE2 wrapper), catalog, stateops, transfer bookkeeping, vault crypto. emu-netd owns
   tokio, iroh, the control socket, mDNS and all I/O.
3. **iroh 1.7, own transfer protocol** (not iroh-blobs, still 0.x). Per-chunk sha256 lists plus the final sha256.
4. **Wire format: length-prefixed JSON** (u32 big-endian length, max 1 MiB per frame; raw bytes only for blob data).
   Easier to debug and test from Node; no CBOR dependency.
5. **Canonical JSON for signatures: our own `canon` module** for the subset we sign (objects, arrays, strings,
   integers within 2^53, booleans; floats rejected), byte-identical to RFC 8785 for that subset, tested against
   vectors. Fewer dependencies than a general JCS crate.
6. **PAKE = `spake2` 0.4** (RFC 9382, unaudited crate) with both device ids bound and explicit key confirmation.
7. **QR drawn by netd** (`qrcode` crate -> SVG string), shown with `<img src="data:image/svg+xml;base64,...">`.
   No vendored JS library. Desktops do not scan QR codes in Round 3; desktop-to-desktop pairing uses the code (B).
   The QR flow (A) is built and tested through the API (`pair.scan` with the QR text, as the phone will send it).
8. **Secrets at rest**: one netd secrets file `<configDir>/identity/device.json` (signing seed, box secret, vault key)
   encrypted with a wrap key that Electron keeps via **async** `safeStorage` (sync API is deprecated) and passes to
   netd on stdin. No keyring (`basic_text`), `npm run server` or headless: plain file, mode 0600 (dir 0700), Fix-it
   warns. A wrapped file without its wrap key makes netd report `locked`; it **never** silently makes a new identity.
9. **Sockets**: `ui/server.js` stays `127.0.0.1` + `allowed(req)`. netd's control socket binds `127.0.0.1:0` and needs
   a per-launch 32-byte token sent on stdin. The **only** non-loopback socket is netd's iroh QUIC endpoint (needed for
   LAN and away-from-home, per DECISIONS 2026-12-01): mutually authenticated by device keys; every ALPN except
   `emumenu/pair/1` refuses non-members; `pair/1` is accepted only while this device has a pairing session open.
10. **netd starts lazily**: when `<configDir>/identity/device.json` exists, or on the first `/api/devices/*` call. So the
    75 existing test files never spawn it. `EMU_NO_NETD=1` disables it; `EMU_NETD_BIN` points at a dev build.
11. **Test mode** (`EMU_NETD_TEST_LAN_DIR=<dir>`): iroh binds 127.0.0.1, relays and mDNS are off, and the "LAN" for
    code pairing and peer addresses is a shared folder where each netd writes `<deviceId>.json` (session advert and
    addresses). Used by Node tests and the P5 drive. Never set in packaged builds (netd ignores it unless built with
    `debug_assertions` or `--features test-lan`; release builds refuse it).
12. **netd owns merge state**: Node pushes its own state changes; netd stamps HLCs, keeps the op log, and tells Node
    only when a remote op wins (`state.apply`). Node never needs HLC code.
13. **Node owns paths**: netd serves only items Node registers (`serve.set`) and writes downloads only under roots
    Node registers (`paths.set`); dest paths are checked again in netd (absolute, inside a root, no `..`).
14. **Firmware install by the menu** mirroring Ryubing's own layout (R-RYUFW), with the old `registered` folder kept as
    `registered.emulator-menu.bak`; fallback button runs Ryujinx `--install-firmware <path>` (Ryujinx asks Yes/No).
15. **Vault crypto streams**: firmware is hundreds of MB, so at rest and in transit items use chunked XChaCha20-Poly1305
    (1 MiB chunks, counter nonces, last-chunk flag against truncation). In transit the key comes from an ephemeral
    X25519 exchange with the receiver's `boxPub` (a streaming "sealed box").
16. **Legacy share retired after S6 acceptance**: hidden under Settings -> Library -> "Legacy sharing (old)" and off for
    anyone not already using it; code removed in Round 5. `test/server-library.test.js` keeps passing until then.
17. **No new tests in GitHub Actions** (owner rule since Round 1b). `release.yml` only gains the netd build.

## Corrections to the original specs (apply in the matching commit; list them in HANDOFF notes)

| Spec | What it says | What is true / the fix |
|---|---|---|
| S5 Where the code lives | `Cargo.toml` workspace with `crates/*`, `daemon/` untouched | needs `exclude = ["daemon"]` and `/target` in `.gitignore` |
| S5 data shapes | RFC 8785 canonical JSON | own `canon` module for the signed subset (no floats), RFC 8785-identical there |
| S5 UI | QR library vendored under `ui/assets/` (R-QRLIB) | netd returns an SVG (`qrcode` crate); nothing vendored |
| S5 trust model | `safeStorage.isEncryptionAvailable()` | sync API deprecated (removed in Electron 46): async API + wrap key on netd's stdin |
| S5 flow B | mDNS `_emumenu-pair._udp` | `mdns-sd` service in netd; test mode uses a shared folder instead |
| S5 step 6 | two netd on loopback | needs test mode (decision 11) |
| S6 transfer | `iroh-blobs` preferred | own protocol over iroh 1.x streams with per-chunk hashes (iroh-blobs still 0.x) |
| S6 sync | CBOR or JSON | length-prefixed JSON |
| S6 discovery | "iroh's local discovery" | separate crate `iroh-mdns-address-lookup`; n0 DNS/pkarr off |
| S6 relays | n0 relays "free, no SLA" | also "development and hobby use only", rate-limited, only latest iroh supported: keep netd's iroh current |
| S6 server | netd always runs | starts lazily (decision 10) so existing tests never spawn it |
| S6 state sync | Node keeps the op log | netd keeps it and emits `state.apply` (decision 12) |
| S7 decisions 5 | firmware via CLI if Ryujinx has one | `--install-firmware` exists but opens the GUI with a Yes/No dialog: menu installs itself, flag is the fallback |
| S7 checks | firmware version from the game's needs | not readable without decrypting NCAs; version = label + `Using Firmware Version:` log line; "too old" is best effort |
| S7 risks | "S11's content guard blocks key files" | guard cancelled 2026-12-09; add `*.keys` etc. to `.gitignore` instead |
| S7 vault | X25519 sealed box per item | streaming chunked AEAD (firmware is large) |
| S11 slice 3 | package netd via `extraResources` | also `release.yml` must build netd (it only builds the daemon today) |

## Risks

1. **Security core** (identity, group log, pairing, vault). Mitigation: Opus builds it; property tests; explicit
   threat-table review written to `research.md` (S5 step 7) and repeated for the vault (P3).
2. **Unaudited PAKE crate**. Mitigation: key confirmation, attempt limits, LAN only, short sessions; QR path preferred.
3. **iroh API names** differ from what the specs assume (1.x renamed node -> endpoint, discovery -> address lookup).
   Mitigation: P2 step 1 is a prototype; the Opus builder reads docs.rs for 1.7 first.
4. **Public relays**: rate-limited, hobby-only, latest-version-only. Big downloads away from home may crawl or break
   after an iroh release. Mitigation: relay setting, self-hosted relay recommendation (Q1), keep iroh current.
5. **Firmware install outside Ryujinx** may break with a future Ryubing. Mitigation: backup, fallback button, owner check.
6. **Secrets on Linux without a keyring** are plain 0600 files. Mitigation: Fix-it warning; never in logs; never in repo.
7. **Container limits**: no second machine, no real NAT, no keyring, no Ryujinx, no phone. Loopback tests and the
   fake LAN cover logic only; the owner-only checks in HANDOFF cover the rest.
8. **Build time and size**: iroh pulls in rustls, quinn-like `noq`, reqwest. Release builds per platform get slower;
   `rust-cache` in `release.yml` must cover the root workspace too.
9. **Input regressions** in `pollGamepad()` from new overlays (devices, downloads, keys). Same pattern as `importui.js`.

## Open questions for the owner (recommended answer first)

1. **Relays for away-from-home downloads? (console README Q3)** Recommended: **start on n0's free public relays** (no
   setup; fine for pairing, sync and small files), with a Settings field for your own `iroh-relay` URL, and **self-host
   one relay on a small VPS (about $4-6/month) before relying on multi-GB downloads away from home**. n0 says its
   public relays are for "development and hobby use", rate-limited, and only support the newest iroh. Alternatives:
   self-host from day one; or relays off (LAN + Tailscale addresses only).
2. **Send keys automatically to a newly paired device? (console README Q5)** Recommended: **yes, with a notification on
   both devices** (you approved the device when pairing), plus the "Ask me before sending keys" switch (default off).
   Alternative: ask every time.
3. **Remove the S0 `config.json` mirror of marks and last played now?** Recommended: **yes: stop writing it in this
   round, keep reading the old values once** (so nothing is lost), and change `test/itemstate.test.js` for that. Cost:
   if you later roll back to a build from before Round 1 (no `items/state.json`), marks made after this change are missing there. Alternative: keep
   the mirror until Round 5.
4. **Which Ryujinx do you run?** Recommended answer we assume: **Ryubing stable from Flathub (1.4.x) on Linux and the
   Ryubing 1.4.x zip on Windows**. Research used Ryubing 1.4.0 / Canary 1.4.6 source. Say so if you use something else.

None blocks P1 steps 1-5. Q1 is needed by P2 step 5 (settings default), Q2 by P3 step 3, Q3 by P4 step 4.
