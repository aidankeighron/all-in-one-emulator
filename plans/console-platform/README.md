# Console platform plan

Planned 2026-12-01 on branch `claude/charming-babbage-560sqm`. Start here, then follow [HANDOFF.md](HANDOFF.md).
Decision history: [DECISIONS.md](DECISIONS.md). Original idea pages (HTML, for background only):
`reference/roadmap-v1-original-ideas.html`, `reference/build-plan-v2-superseded.html` (superseded where this plan differs).

## Goal

Turn the Emulator Menu (Electron menu + Rust controller daemon, Dolphin and Ryujinx) into a personal console platform
for the owner's own devices: categories for games and movies, a movie player with series, an importer that keeps the
library organised, devices that pair securely and share files at home and away, keys and firmware moved privately
between those devices, LAN streaming, a native phone app, a console session, and easy install and updates.

It is a personal project. Others can use the open-source app by setting up their own devices. **The project never
ships, hosts, indexes or links to games, keys, firmware or movies.** Everything comes from files the user adds.

## Current state of the repo (verified 2026-12-01)

- Electron app (`electron/main.js`, `preload.js`) loading the menu from a Node HTTP server (`ui/server.js`) that listens
  on **127.0.0.1 only** and rejects other `Host`/`Origin` values (`allowed(req)`). One page, `ui/index.html`
  (5,493 lines), holds all UI and input code; the pause menu is the same page in a second window (`?pause=1`).
- Games: `ui/lib/roms.js` scans `<romsDir>/<folder>/<file>` one level deep; folders and extensions come from
  `emulators.json` (Dolphin: `wii`, `gamecube`; Ryujinx: `switch`). Game id = `sha1(path).slice(0,12)`. Archive import
  runs only inside the ROMs folder, with no review step.
- Marks (star / backlog "green square" / none) and last played are in `config.json`, keyed by path. Save slots are keyed
  by `console/slug(title)`. Covers are cached by game id (`ui/lib/artwork.js`: GameTDB by disc id, Wikipedia by name).
- Sharing: `ui/lib/library.js` is a one-to-one plain-HTTP share with a 12-character access key on `0.0.0.0:8765`.
- Input: the page reads gamepads itself. LB/RB page (and the Controllers page sits left of page 0); **LT/RT are not used
  on the home grid** (they only scroll open overlays when the right stick is idle). With the controller daemon running,
  the page reads the daemon's virtual Xbox pads. Back + Start (held) is the pause chord, in `ui/lib/hotkey.js` (Linux
  joystick numbering, where 6/7 are Back/Start, not triggers) and in the daemon router.
- Daemon (`daemon/`): Rust, SDL2, virtual pads (uinput / ViGEmBus), DSU server on 127.0.0.1:26760, control socket on
  127.0.0.1:26780 with commands for slot assignment only. No network input source.
- Updater: git checkout only (`ui/lib/updater.js`); AppImage must be replaced by hand.
- Tests: 38 files in `test/`, run by `npm test` = `node --test test/*.test.js`. `node_modules` is not installed in this
  checkout, so the planner did **not** run the tests; HANDOFF step 0 records the baseline.
- No CI (`.github/` absent), no git hooks, no tracked content files (checked with `git ls-files`).
- Known doc drift: README says X opens Settings and Y imports from the grid; in the code X/Y on a grid tile change the
  mark. S1 fixes the README.

Not verified by reading: `ui/lib/system.js` internals, `ui/lib/wifi.js` password entry, the daemon's split Joy-Con
trigger mapping, the Node version inside Electron 44, every Settings screen.

## Decisions (summary; dated log in DECISIONS.md)

| Area | Decision | Why |
|---|---|---|
| Audience | Owner's own devices only; no friends, hub, invites, quotas, admin | Legal risk and complexity of sharing with others |
| Content | Never ship/host/index/link content (content guard cancelled 2026-12-09) | Keeps the open-source repo clean and safe |
| Dropped | Compression/archive tier, tvOS, emulators beyond Dolphin and Ryujinx | Owner's call; small gains or not feasible |
| Paused | 1080p conversion | Keep originals at full quality; minimal compatibility pipeline only |
| Keys/firmware | Local import + peer-to-peer encrypted vault between paired devices; **no Google Drive or cloud** | Owner's call; avoids sign-in and cloud copies |
| Importer | Watched folders; files are **moved** into a managed layout after a review screen; journalled, undoable, dedupe by hash | Organised library without losing files |
| Pairing | Discord-style QR scanned by a trusted device (usually the phone) + short-code fallback + first-device bootstrap; signed device-group log, no server | Easy and secure without accounts |
| Networking | Downloads and state sync on LAN **and** away from home; **streaming LAN-only** | Owner's call |
| External connectivity | **iroh** (QUIC, hole punching, relay fallback) in a Rust sidecar sharing a core crate with the phone app; Tailscale/WireGuard works as a fallback path | See S6 comparison |
| Topology | Peer-to-peer mesh, no master; home node not designed now but not precluded | No single point of failure |
| Mobile | Native app; platform open (recommend Android first); shared Rust core via UniFFI | Offline movies, background downloads, QR approval |
| Metadata | TMDB with the owner's own key entered in Settings; cached; game art unchanged | No key in the repo |
| Storage | JSON files with atomic writes (`<configDir>/items/`), schemaVersion everywhere | Same pattern as `config.js`; SQLite in Node 22 is still experimental |
| Player | HTML5 video + ffmpeg remux/transcode fallback; resume keyed by content hash; Start over; series | Owner's call (v1 option B) |

## Architecture

```mermaid
flowchart LR
  S0[S0 Library core] --> S1[S1 Categories]
  S0 --> S2[S2 Importer]
  S0 --> S4[S4 Video compat]
  S4 --> S3[S3 Player + series]
  S1 --> S3
  S2 --> S3
  S0 --> S5[S5 Identity + pairing]
  S5 --> S6[S6 Device network]
  S5 --> S7[S7 Keys + firmware vault]
  S6 --> S7
  S4 --> S8[S8 LAN streaming]
  S6 --> S8
  S5 --> S9[S9 Native mobile]
  S6 --> S9
  S8 --> S9
  S1 --> S10[S10 Console mode]
  S2 --> S10
  S0 --> S11[S11 Install, Fix-it]
  S0 --> S13[S13 Release + update]
  S4 --> S12[S12 Headless node]
  S6 --> S12
```

Arrows mean "build the left one first". S11 grows a slice every round.

Process view after Round 3:

```
Electron window --http 127.0.0.1--> ui/server.js (Node: library, importer, player, video jobs)
                                        |-- localhost socket --> daemon/ virtualpad-daemon (controllers, unchanged)
                                        '-- localhost socket + token --> emu-netd (Rust: iroh, pairing, sync, transfer, vault, LAN streams)
Phone app (Kotlin) --> emu-core via UniFFI (same Rust code as emu-netd)
```

New code locations: `crates/emu-core`, `crates/emu-netd`, `crates/emu-mobile-ffi` (Cargo workspace at repo root;
`daemon/` stays its own crate), `mobile/android/`, `ui/lib/items.js` and friends, `ui/lib/importer/`, `ui/lib/video/`,
`ui/lib/media/`, `ui/assets/nav.js`, `ui/lib/packagedupdater.js`, `ui/lib/setup.js`, `.github/workflows/` (S13).

## Specs

| Id | Spec | Round | Builder |
|---|---|---|---|
| S0 | [Library core](S0-library-core.md) | 1 | sonnet |
| S1 | [Categories and navigation](S1-categories-navigation.md) | 1 | sonnet |
| S2 | [Local importer](S2-local-importer.md) | 1 | sonnet (+opus review of safe move) |
| S4 | [Video compatibility pipeline](S4-video-compat-pipeline.md) | 2 | sonnet (+opus stream.js) |
| S3 | [Movie player and series](S3-movie-player-series.md) | 2 | sonnet |
| S5 | [Device identity and pairing](S5-device-identity-pairing.md) | 3 | opus |
| S6 | [Device network](S6-device-network.md) | 3 | opus (+sonnet UI) |
| S7 | [Keys and firmware vault](S7-keys-firmware-vault.md) | 3 | opus (+sonnet UI) |
| S8 | [LAN streaming](S8-lan-streaming.md) | 4 | sonnet (+opus LAN rule) |
| S9 | [Native mobile app](S9-native-mobile-app.md) | 4 | opus (+sonnet screens) |
| S10 | [Console mode](S10-console-mode.md) | 5 | opus (+sonnet screens) |
| S11 | [Install, update, troubleshooting](S11-install-update-troubleshoot.md) (content guard cancelled) | every round | sonnet |
| S13 | [Release, install and update](S13-release-install-update.md) | 1b | sonnet (+opus workflow, updater) |
| S12 | [Headless node](S12-headless-node.md) | 5 | sonnet |

## Risks

1. **Security core (S5-S7)**: weak pairing or a bug in membership checks exposes the library and the keys vault to the
   local network or the internet. Mitigation: Opus builds it, property tests, a written review against the threat table.
2. **Connectivity**: hole punching fails on some networks; public relays are free but without guarantees. Mitigation:
   relay setting for a self-hosted `iroh-relay`; Tailscale works as a fallback path.
3. **iroh maturity** (API churn, mobile bindings). Research first (R-IROH); fallback transfer protocol written in S6.
4. **Losing files in the importer**. Mitigation: journal, verify before removing, trash instead of delete, recovery tests.
5. **Input regressions** on the home grid (many special cases in `pollGamepad`). Mitigation: pure `ui/assets/nav.js`
   with tests, and S1's manual checklist per controller type.
6. **Save slots keyed by title**: any change to titles or consoles orphans saves. S0/S2 never rename game files.
7. **iOS limits** on background downloads and local play (S9).
8. **ffmpeg** licensing and live 4K transcoding speed (S4).

## Deferred (not planned now)

- **1080p conversion** of movies (paused by the owner; S4 is built so a job type could be added later).
- **Home node** / preferred always-on source (mesh does not need it; a flag can be added to S6 later).
- **Other emulators** beyond Dolphin and Ryujinx (adding one stays config-only per S1).
- **Compression / archive tier** (RVZ/NSZ, cold storage) — dropped.
- **TV clients** (tvOS, Android TV, smart TV apps) — dropped/deferred; Moonlight covers games on TV boxes.
- **Cloud key sync** (Google Drive or any cloud) — dropped.
- Custom game streaming client (only if Moonlight is not enough), custom OS image, profiles, skip intro.

## Owner answers (2026-12-15)

- **Q1 Phone platform: Android only.** No iOS work (drop the iOS rows of S9 and R-IOS-BG).
- **Q2 Wii games on the phone: Dolphin on Android**, stored and played locally.
- **Q4 Tailscale does not count as "home" for streaming**: streaming stays LAN-only (private-network, direct path).

## Open questions for the owner

Recommended answer first. None blocks Round 1.

1. **Phone platform?** Recommended: **Android first**, iOS later on the same Rust core. Android can play Wii games
   locally (Dolphin), run long downloads in the background, and needs no developer fee. Do you use Android, iPhone, or both?
2. **"Download Wii games to the phone" means?** Recommended: **store and play locally on Android with Dolphin**, and on
   iPhone store only (as a carrier to move games between computers). Or do you only want to store them?
3. **Relays for away-from-home downloads?** Recommended: start on n0's free public iroh relays, then self-host one
   `iroh-relay` on a small VPS (about $4-6/month) before relying on big downloads away from home. Or self-host from day
   one? Or would you rather install Tailscale on every device and skip relays?
4. **Should Tailscale addresses count as "home" for streaming?** Recommended: **no** (streaming stays strictly LAN, as
   you asked). Say yes only if you want to stream over your own tailnet.
5. **Keys sent automatically to a newly paired device?** Recommended: **yes, with a notification** (you approved the
   device when pairing). Or ask every time?
6. **Default category on start-up?** Recommended: **Everything** (looks like today), then remember the last one.
7. **Media folder location?** Recommended: `~/Videos/Emulator Menu` (Windows: `Videos\Emulator Menu`), separate from the
   ROMs folder so the emulators never get access to movies.
8. **One shared watch history** for everyone using a device? Recommended: **yes** (no profiles).

## Research items (do before the step that needs them; write results in `research.md` next to this file)

| Id | Question | Needed by |
|---|---|---|
| R-IROH | iroh version/API stability, n0 relay terms and limits, `iroh-blobs` status, Windows/Android builds, local discovery | S5, S6 |
| R-PAKE | CPace vs SPAKE2 crate choice and audit status | S5 |
| R-QRLIB | QR render library for the page (vendored, licence) and scanner on Android | S5, S9 |
| R-TMDB | Current TMDB API terms, attribution text/logo, rate limits, v3 key vs v4 token | S3 |
| R-FFMPEG | Which ffmpeg build to fetch on Windows, licence (LGPL/GPL), detection on Linux | S4, S11 |
| R-HDR | HDR/Dolby Vision tone-mapping in the transcode path | S4 |
| R-RYUFW / R-RYULOG | How Ryubing installs firmware (CLI?) and which log lines mean missing keys / old firmware | S7 |
| R-SAFESTORAGE | Electron `safeStorage` backends on Linux, detecting `basic_text` | S5, S7 |
| R-SUNSHINE | Sunshine LAN-only settings, app list format, PIN pairing API | S8 |
| R-MOBILE / R-IOS-BG / R-DOLPHIN-ANDROID | UniFFI+iroh on Android, iOS background transfer limits, opening a game in Dolphin Android | S9 |
| R-DOLPHINSRC | An official Dolphin Windows download the menu can install from | S11 |
