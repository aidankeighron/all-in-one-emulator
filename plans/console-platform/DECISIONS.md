# Decisions log

Newest last. "Supersedes" names what each decision replaced (v1 = `reference/roadmap-v1-original-ideas.html`,
v2 = `reference/build-plan-v2-superseded.html`).

| Date | Decision | Supersedes |
|---|---|---|
| 2026-12-01 | Personal project for the owner's own devices only. No friend sharing, hub, invites, quotas or admin app. Others use the open-source app with their own devices. | v1 private shared network with hub, invites, quotas, admin app |
| 2026-12-01 | Content rule: the project never ships, hosts, indexes or links to games, keys, firmware or movies. A content guard runs in `npm test`, a pre-commit hook and the build. | v1 legal note (left as a choice); v2 rule kept and made concrete |
| 2026-12-01 | Compression/archive tier dropped. | v1 section 8, v1 phase 7 |
| 2026-12-01 | tvOS dropped; TV clients deferred. | v1 "Can it be a tvOS app", v2 note |
| 2026-12-01 | Only Dolphin and Ryujinx; adding an emulator must stay config-only. | v1/v2 question "next emulators" |
| 2026-12-01 | 1080p conversion paused; movies keep original quality. Video pipeline reduced to probe, remux/fallback, subtitles; background jobs still pause while an emulator runs. | v2 S4 "1080p rule", v2 open questions 1 and 2 |
| 2026-12-01 | Keys and firmware: local import plus an encrypted peer-to-peer vault between paired devices only. No Google Drive or any cloud. Plain-language errors for missing keys and old firmware. | v2 S7 Drive levels 1-3, v2 open question 6 |
| 2026-12-01 | Importer keeps watched folders and **moves** found files into a managed per-category layout after a review screen; safe move, journal, undo, dedupe by hash, controller-only. | v1 "keep in place, copy, or move"; v2 S2 |
| 2026-12-01 | Pairing like Discord QR login: a trusted device scans the new device's QR and approves; short-code fallback; first device creates the group; signed device-group log; no central account server. | v2 S5 (code shown on A, typed on B) |
| 2026-12-01 | Downloads, vault and state sync work on the LAN and away from home. Streaming is LAN-only; servers refuse non-private addresses. | v2 "away downloads not built in, install Tailscale" and v2 open question 3 |
| 2026-12-01 | External connectivity: iroh in a Rust sidecar (`emu-netd`) with a shared core crate; Tailscale/WireGuard usable as a fallback path. Pending owner input on relays (README Q3). | v1 "iroh, libp2p or mesh VPN" (open); v2 "Tailscale, not built in" |
| 2026-12-01 | Topology: peer-to-peer mesh with no master; home node not designed now (not precluded). Headless node is the same code with no UI, late and small. | v2 "optional home node" preference in S6 |
| 2026-12-01 | Mobile: a native phone app (download Wii games and movies, watch movies, controller, keyboard, QR approver, remote). Platform undecided (README Q1). | v1/v2 "mobile web page / PWA first, no native app", v2 open question 4 |
| 2026-12-01 | Movie metadata from TMDB with the owner's own key entered in the app, cached locally; no key in the repo. Game art stays in `artwork.js`. | v1/v2 open metadata question |
| 2026-12-01 | Player: HTML5 video in Electron with ffmpeg fallback; resume keyed by content hash; Start over; series. | v1 options A/B/C (B chosen) |
| 2026-12-01 | Rounds: R1 S0, S1, S2; R2 S4, S3; R3 S5, S6, S7; R4 S8, S9; R5 S10, S11, S12; S11 grows every round. First work is S0 + S1. | v2 rounds (same order, S11 slices made explicit) |
| 2026-12-01 | Navigation: LB/RB page, LT/RT category (wrapping), dropdown at top, per-category remembered page, virtual categories Favorites, Recently played, Continue watching, Everything; star/square/none marks per item. | v1 section 1, v2 S1 |
| 2026-12-01 | Item storage is JSON with atomic writes and `schemaVersion` (planner's decision, S0). | v2 S0 risk "JSON vs SQLite, decide in this system" |
| 2026-12-09 | Content guard cancelled by the owner (no `scripts/content-guard.js`, pre-commit hook, `npm run guard` or build guard). The content rule itself (never ship, host, index or link content) stays. | 2026-12-01 content-guard part of the content rule; S11 slice 1 |
| 2026-12-09 | New S13, Round 1b (right after Round 1): GitHub Actions build Windows NSIS + portable and Linux AppImage (with the Rust daemon) on a pushed `v<version>` tag and publish one GitHub Release; installed apps update from GitHub Releases with `electron-updater` (portable only links to the Release); first-run setup screen; owner cuts releases. Unsigned builds, no automatic rollback (roll forward). | S11 slice 5 packaged auto-update and one-click setup (Round 5); S11 "signed update metadata, rollback on failed start" |
