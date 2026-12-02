# S12 Headless node

Status: not started. Round 5 (late, small). Builder: [sonnet].
Depends on: S4, S6 (and S5 for pairing).

## Purpose

The same code with no screen: a box (NAS, mini PC, server) that holds files and serves them to the owner's devices.
It is an ordinary group member, not a master; the mesh works the same with or without it.

## Current state

`ui/server.js` already runs without Electron (`npm run server`, `require.main === module` starts it on port 3000,
127.0.0.1). It also starts controller-related work (`watchControllers`, joycond helper, kiosk refresh, Bluetooth) that
a headless box does not need.

## Decisions

1. Entry point `ui/headless.js` (new): starts the library (S0), importer watch (S2), video jobs (S4) and netd (S6),
   **not** the menu HTTP UI, controller daemon, kiosk, Bluetooth or audio. Shares the same `configDir` layout.
2. Management: a tiny local web page on `127.0.0.1` for status (reach it over SSH port forwarding), plus pairing via
   the **code** flow (S5 B) printed in the log and on that page, or the QR printed as text in the terminal.
3. Packaging: a systemd user/system unit template and a Dockerfile (Node + `emu-netd` + ffmpeg); a Windows service is
   research only.
4. It may run S4 background jobs (subtitle extraction, phone-ready copies) at any time, since no games run on it
   (`isBusy` returns false).
5. Nothing in this design makes it special; a later "preferred source" flag (deferred home-node idea) could point at it.

## Files to touch

`ui/headless.js` (new), `ui/server.js` (split start-up so headless can reuse library/import/video/devices parts without
the UI parts; keep `start()` behaviour identical for the app), `scripts/headless/emulator-menu-node.service` (new),
`Dockerfile` (new), `README.md`, `test/headless.test.js` (new).

## Acceptance checks

- `test/headless.test.js`: starting `ui/headless.js` with a temp config does not start the controller watchers or the
  menu UI port; netd starts; a paired loopback desktop sees its catalog.
- Existing server tests pass unchanged (the split must not change `server.start()`).
- By hand: a box with no display pairs by code, appears as a source, and serves a movie to the phone; it restarts
  cleanly after a power cut (systemd `Restart=on-failure`, journal recovery from S2).

## Risks

Low, if S6 keeps networking out of Electron-only code. Watch for `require`s of Electron-only or desktop-only modules in
shared paths.
