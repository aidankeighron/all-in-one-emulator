# P5 Headless Chromium drive: pairing and device screens with two servers

Builder: [sonnet]. After P4 is committed. Same method as the S1/S2/Round 2 drives (see S1 and S3 "As built": Playwright,
a fake standard gamepad injected into the page, `pageerror` listener). Fix what breaks (commit with the prefix of the
files touched: `S5:`, `S6:`, `S7:`), then record the run in the **"As built"** sections of
`plans/console-platform/S5-device-identity-pairing.md` and `S6-device-network.md` (one line in S7 for the keys screen).

Nothing from this drive is committed: script, temp dirs, fake files and screenshots live in the session scratchpad.
Never use real keys, firmware, games or movies; never use n0's relays (test mode has relays off).

## Setup

1. `npm run build:netd` (debug build is fine: `cargo build -p emu-netd --features test-lan`), note the binary path.
2. Browser: global `playwright@1.63.0` is installed; use `/usr/bin/google-chrome` via `chromium.launch({ executablePath })`
   or `npx playwright install chromium`. If neither works, write "drive not possible: <reason>" in HANDOFF and stop.
3. Scratch dir `$T`: `$T/a/{home,cfg,roms/wii,media}`, `$T/b/{home,cfg,roms/wii,media}`, `$T/lan` (shared fake LAN).
   One fake game on A only: `head -c 4096 /dev/urandom > "$T/a/roms/wii/Alpha Test.iso"` (random bytes, not a game).
4. Start two servers (background, logs to `$T/a.log`, `$T/b.log`):
   ```
   HOME=$T/a/home XDG_CONFIG_HOME=$T/a/cfg PORT=3101 ROMS_DIR=$T/a/roms MEDIA_DIR=$T/a/media EMU_NO_DAEMON=1 EMU_NO_HOTKEY=1 \
     EMU_NETD_BIN=<path> EMU_NETD_TEST_LAN_DIR=$T/lan npm run server
   HOME=$T/b/home XDG_CONFIG_HOME=$T/b/cfg PORT=3102 ROMS_DIR=$T/b/roms MEDIA_DIR=$T/b/media EMU_NO_DAEMON=1 EMU_NO_HOTKEY=1 \
     EMU_NETD_BIN=<path> EMU_NETD_TEST_LAN_DIR=$T/lan npm run server
   ```
   (`ROMS_DIR`, `MEDIA_DIR`, `PORT`, `EMU_NO_DAEMON`, `EMU_NO_HOTKEY` checked in `config.js`/`server.js` on 2026-12-11.)
5. Two pages: `http://localhost:3101` (A) and `http://localhost:3102` (B), each with the fake pad and a `pageerror`
   collector. Drive with pad buttons (A/B/X/Y, D-pad, LB/RB) only, except text entry where the on-screen keyboard is
   driven by pad too; keyboard only for the separate keyboard pass (step 11).

## Checks (numbered; record each as passed / failed / fixed)

1. A: Settings -> Devices (LB/RB to the tab). Shows "Start My devices" and "Add this device to my devices". No errors.
2. A: Start My devices, keep the name "My devices". The list shows one member "this device" with A's name.
3. B: Settings -> Devices -> Add this device. A QR image is visible (natural size >= 300 px), a 2-word label and B's
   name; Y switches to "Use a code instead" and shows 8 digits and a countdown. Screenshot both states.
4. A: Add a device -> Enter a code. Within 4 s B's session appears in the list (from the fake LAN dir).
5. A: type a wrong code 3 times. A shows the failure each time; B shows a **new** code after the third.
6. A: type B's current code. Both pages show the SAS dialog with the **same 6 digits**, A shows "Add <B name> ...",
   B shows "<A name> wants to add this device ... (1 device)".
7. B presses B (cancel): A's dialog closes with "Cancelled on the other device" within 2 s. Repeat 4-6, then accept on
   both. Both lists show 2 members; A shows the toast "<B> was added by <A> at hh:mm".
8. B: the grid shows A's "Alpha Test" as a remote tile with "on <A name>"; A on it -> "Download from my devices" ->
   Downloads screen shows progress, then done; the file exists under `$T/b/roms/wii/` with identical sha256.
9. A: star "Alpha Test"; within 5 s B shows the star on its (now local) copy (state sync by content key).
10. Devices tab on both: the other device is "online", path `direct`; Settings shows relays "off (test mode)".
    Network checks block lists the P4 checks; `secrets` says "stored unencrypted (mode 0600)" (no keyring in the container).
11. Keyboard pass: Escape closes the Devices overlays; `[`/`]` still change category on the grid; Enter confirms dialogs.
12. A: remove B (asks twice). B shows "This device was removed from My devices" and its list shows "not in a group";
    B's grid no longer shows anything "on <A name>"; B's next pairing attempt must start fresh.
13. Keys screen (S7) on A: opens, shows "No prod.keys" with the plain message; "Add from a folder" browses `$T/a/home`;
    do not import anything real (optionally a generated fake `prod.keys` with random hex in `$T/a/home/fake/`; then
    confirm the screen and `GET /api/keys/status` never show the hex). Delete the fake afterwards.
14. Logs: `grep -E '[0-9]{3} [0-9]{3}|[0-9]{8}' $T/a.log $T/b.log` finds no SAS or code; no token in the logs.
15. Afterwards: both servers stopped, `pgrep -fa emu-netd` empty within 3 s (netd exits when its parent goes).

## Fix and record

Fix anything that fails (page errors, focus traps, a button leaking to the grid behind an overlay, missing toasts),
rerun the failing part, `npm test` and `cargo test --workspace` green, commit. Record in S5/S6 "As built": date, method,
each check result, what was fixed, and "Not tested: QR scan by a phone (S9), real LAN mDNS between two machines, relays,
away-from-home, Electron safeStorage on a real keyring, real Ryujinx keys/firmware, real controllers".
Tick P5 in [HANDOFF.md](HANDOFF.md).

## Acceptance

Every check passed or was fixed, no `pageerror`, results written in the specs, nothing generated is committed
(`git status` shows only intended source/doc changes).
