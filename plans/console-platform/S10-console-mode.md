# S10 Console mode

Status: not started. Round 5. Builder: **[opus]** for the Linux session and power/crash handling; [sonnet] for the
controller-only screens.
Depends on: S1, S2 (folder browser). Uses S9 (phone keyboard) when present.

## Purpose

Turn the computer on and it is only this app, usable with just a controller; the Linux desktop stays available.
Builds on the existing kiosk mode.

## Current state (verified in part)

- `ui/lib/system.js` already writes auto-login config for GDM, SDDM and LightDM (`gdmConfig`, `sddmConfig`,
  `lightdmConfig`), a desktop entry and a launcher script, applies GNOME settings (no lock or sleep), and
  `refreshKiosk()` makes kiosk mode restart the menu if it closes by accident. The README "Kiosk mode (Ubuntu)" and
  "The System tab" sections describe it. Not read line by line by the planner.
- On-screen keyboards already exist in `ui/index.html`: the admin password box (`pw`) and the save-sheet keyboard
  (`sheet.kb`). Wi-Fi setup exists (`ui/lib/wifi.js`); whether its password entry is controller-only was not verified.
- Mouse/keyboard-only spots seen while planning: Electron `pick-file` (Locate an emulator on Windows) and `pick-folder`
  (ROMs folder) dialogs in `electron/main.js`; the Game library address and key text inputs in Settings. The full list
  is step 1.

## Decisions

1. **Console session** on Linux: an extra login session "Emulator Menu (Console)" that runs the app inside the `cage`
   kiosk compositor (Wayland). Auto-login can target it. Holding a controller combo for 5 s at the menu offers
   "Switch to desktop" (logs out to the greeter). Keep the current kiosk mode as the simpler option.
2. One shared controller on-screen keyboard component replaces the two existing ones (same look and buttons).
3. Phone keyboard (S9) is offered wherever text is needed.
4. Crash handling: emulator crash -> back to the menu (already true); app crash in console session -> `cage` restarts it
   via a wrapper loop with backoff; three crashes in a minute -> a minimal recovery screen with "Open desktop" and
   "Copy report".
5. Windows: not a console session; document Windows assigned-access/shell replacement as research only.

## Files to touch

| Path | Change |
|---|---|
| `docs/input-audit.md` | new (step 1 output): every screen and action that needs a mouse or keyboard, with the fix. |
| `ui/lib/system.js` | console session install/remove, session file, wrapper script, auto-login target. [opus] |
| `ui/lib/console-session/` | new: session `.desktop` file template, wrapper script template. [opus] |
| `ui/index.html` | shared on-screen keyboard; replace remaining mouse-only actions from the audit. [sonnet] |
| `electron/main.js` | keep dialogs only as mouse fallbacks; never the only path. [sonnet] |
| `test/console-session.test.js` | templates and install plan (pure, like the existing `system.test.js`). |

## Implementation steps

1. [sonnet] Input audit: walk every screen with only a controller; write `docs/input-audit.md`.
2. [sonnet] Shared on-screen keyboard; replace the two existing ones; tests for its pure parts.
3. [opus] Console session (cage), auto-login target, desktop escape, crash loop, power actions from the controller.
4. [sonnet] Fix the audit list.
5. Commit `S10: console session and controller-only screens`.

## Acceptance checks

- `test/console-session.test.js` and the existing `test/system.test.js` pass.
- By hand on Ubuntu: a fresh boot with no keyboard or mouse reaches the menu and plays a game; Wi-Fi can be set up with
  only a controller (or the phone keyboard); killing the app restarts it; the desktop is reachable from the menu.

## Risks

- Wayland/`cage` and Electron focus and fullscreen behaviour on the owner's GPU; the pause window (separate
  transparent window) inside `cage` must be tested early.
- Emulator windows that pop up dialogs needing a mouse; pre-configure so they never appear.

## Not in S10

A custom OS image (later idea), Windows console session.
