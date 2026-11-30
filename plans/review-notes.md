# Review notes: wired controllers and the Windows pause menu

Review of the Gemini commits `8a9ee70..658e4f2`. Nothing is committed.

## Bug 1: wired controllers do nothing (Windows)

I checked the causes against the bundled SDL source (sdl2-sys 0.37, SDL 2.26.4).

1. **Main cause: real pads were dropped as "our own virtual pad" (`is_own_virtual_gamepad`).**
   - For any 045e:028e device, the old check compared SDL's *player index* with the XInput slots the ViGEm pads own (0-3 once four pads exist).
   - SDL's RAWINPUT driver serves every XInput-class pad on Windows, and it returns -1 from `GetDevicePlayerIndex`. SDL then hands out the first free player number itself (`SDL_FindFreePlayerIndex`, SDL_joystick.c:1351-1359).
   - That number has nothing to do with XInput slots. A real wired 360 pad or clone (both use 045e:028e) gets 0-3 when it is present at daemon start. It also gets one of those numbers on every replug, because it is given back the index that `sync_player_indices` had moved it to (that index was freed on unplug). The pad was then ignored without any message.
   - Bluetooth pads (HIDAPI, other VID/PID) never reach that check, which is why they always worked.
2. **Slot exhaustion.**
   - A pad without a serial number (every RAWINPUT/XInput pad) got the id `sdl:vid:pid:name:<instance>`, so every replug looked like a new controller.
   - The router keeps a disconnected controller's slot reserved forever. After a few replugs, all four slots were reserved and the next pad got no slot, so it did nothing.
3. **XInput correlation fed a wired pad its own virtual pad.**
   - SDL RAWINPUT matches each XInput-class pad to the one XInput slot whose state matches it, then reads triggers, Guide and battery from that slot and sends rumble to it (SDL_rawinputjoystick.c:1570-1800).
   - All XInput slots belong to our ViGEm pads, and they mirror the physical pad. So the wired pad gets matched to its own virtual pad.
   - Result: the triggers read back what the daemon wrote, so they stay at 0. Guide never fires, and rumble goes to the virtual pad.

### Changes in `daemon/src/main.rs`

- **Device recognition.** `own_virtual_pad_reason()` is a pure function with unit tests. It uses positive evidence only:
  - the device path is one of our virtual devices' paths (Linux uinput);
  - the device name is `Virtual Pad N`;
  - the ViGEmBus PnP ancestry check gives `Some(true)`;
  - SDL's XInput driver path `XInput#N` names an XInput slot one of our ViGEm pads owns.
- **What it no longer does.** It never uses the player index. Unknown ancestry counts as a physical device and logs a `warn`. A kept 045e:028e device logs at `info`, and an ignored one logs at `info` with the reason.
- **Decided before opening.** The decision is made by device index before the device is opened, so our own pads are never opened. Instance ids we have identified are remembered. The duplicate "added" events SDL sends for controllers present at start are skipped without reopening.
- **ViGEm PnP matching is narrower.**
  - `is_vigem_pnp_path` now returns `Option<bool>`.
  - A bare "virtual gamepad" description no longer counts; it must say "virtual gamepad emulation".
  - `extract_pnp_instance_id_from_sdl_path` rejects ids with fewer than 3 parts (for example `XInput#0`).
- **Stable ids.** `compose_stable_id()` builds the id as follows:
  - the serial number when SDL has one;
  - otherwise `path:vid:pid:<FNV hash of the device path>`, which is stable per USB port;
  - otherwise the old instance-based id.
  - If a second live device would get an id already in use (clones that share a serial), it gets `#instance` appended.
- **SDL hint.** `SDL_JOYSTICK_RAWINPUT_CORRELATE_XINPUT=0`, with a comment explaining why.

### Changes in `daemon/src/router.rs`

- When no slot is free, a newly connected controller takes over a slot held only by disconnected controllers. A slot of the same vid, pid and name is preferred. Stale `sdl:` ids are forgotten, because they can never reconnect.
- A slot held by a connected controller is never taken.
- A controller left without a slot now logs at `info`.

## Bug 2: the pause menu ignores controllers (Windows)

1. **Main cause: focus.**
   - Chromium's Gamepad API on Windows reads Xbox-class pads, including our ViGEm pads, through XInput or Windows.Gaming.Input. WGI only reports input to the app whose window is in the foreground. SDL's own source says the same: "Prefer XInput over WindowsGamingInput, it continues to provide data in the background".
   - The pause window is shown over a fullscreen game. `w.focus()` from a background process cannot take the foreground on Windows (foreground lock), so the window got no gamepad data.
   - Before the daemon, padwatch kept a page polling. Now padwatch idles while the daemon runs.
   - This is consistent with the mouse working: clicking gives the window the focus.
2. **Startup delay.**
   - The pause window waits hidden with background throttling on. Its 400 ms status poll then runs at most once a second, and once a minute after 5 minutes hidden.
   - So when the window was shown, the menu could take seconds to open, and input is ignored until it does (the `if (isPauseWindow && !pauseWindowModalActive())` early return).
3. **Invisible focus in the dark theme.**
   - `:root[data-theme=dark] .wp-btn` (3 selectors) outranks `.wp-btn.pad-focus` and `.wp-btn.confirm` (2 selectors). The focused button kept its dark border and only showed a faint glow.
   - The same rule also hid the yellow "press A again" confirm style.
4. **Minor: held buttons on open.** `heldAtStart` only records buttons during the page's first 4 s, but the pause window is loaded long before it is shown. `markHeldNow()` now records them when the menu opens.

### Fix: the daemon drives the pause menu (it reads controllers in the background, no focus needed)

- **Daemon.**
  - New event `MenuInput {controllerId, slotIndex, buttons[]}`. It is emitted only when a controller's set of held menu buttons changes.
  - Buttons are named in the virtual Xbox layout: a b x y back start lb rb up down left right ls rs.
  - Left-stick directions count as d-pad directions, with hysteresis (engage at 16384, release under 12000).
  - Joy-Con split and combined mappings are applied, the halves of a pair are merged, and a pad without a slot also reports.
  - Router: `on_menu_input`, `update_menu_button`, `update_menu_stick`, `emit_menu_input`. Tests are included.
- **Node.**
  - `ui/lib/virtualpad.js` emits `menu-input`.
  - `ui/server.js` keeps one entry per pad and serves an SSE stream at `GET /api/daemon/menu-input` (`{daemon, pads:[{id,slot,buttons}]}`). It clears the entries on disconnect.
- **Page (`ui/index.html`).**
  - Only the pause window subscribes. While the daemon is connected, `readPads()` returns the state of the daemon pad used last (Wii Remotes still compete by recency).
  - It does not use `navigator.getGamepads()` in that window.
  - Buttons held when the menu opens are ignored until released.
- **Electron (`electron/main.js`).**
  - The pause window gets `backgroundThrottling: false`.
  - On show, the main process also calls `webContents.focus()` and `window.pauseWindowShown()`, which checks the status at once, so the menu opens immediately with the focus on `PAUSE_START`.
- **CSS.** Dark-theme rules restate the focus, hover and confirm styles (`ui/assets/wii-menu.css`).

## Other latent bugs fixed

- **Windows ViGEm `flush()`.** It called `get_user_index()`, a DeviceIoControl, on every 1 ms tick while a pad had no XInput slot (for example, a 5th XInput device). It now asks at most once a second.
- **Duplicate opens at startup.** Controllers present at start were opened twice: once by `open_existing_controllers`, once by SDL's start-up "added" events. This was harmless but noisy, and is now skipped.
- **Linux own-pad detection.** It relied on `controller.name()`, which is the mapping name ("Xbox 360 Controller"), not "Virtual Pad N". It now also uses the joystick name and the exact `/dev/input/eventN` path of our uinput devices. I have not checked whether this was actually broken on Linux.

## Tests run here

- `cargo test` (Linux): 47 tests pass, including 9 new ones.
- `cargo check --target x86_64-pc-windows-gnu`: clean, so the Windows `cfg` code type-checks.
- `npm test`: all tests pass. That includes a new VirtualPadClient `menu-input` test and a new SSE endpoint test.
- The page's inline script passes `node --check`.

## Not verified (no Windows here)

- **Real hardware.** Not run on Windows with real pads. The SDL behaviour above comes from reading its source, not from observation.
- **Wired Xbox pads lose Guide.** With XInput correlation off, Guide on a wired Xbox pad through RAWINPUT is gone, and the triggers come from the combined HID axis, so both at once can't each reach full range.
  - Previously, Guide on those pads was broken anyway: they were mis-correlated to their own virtual pad.
  - The exception is a pad plugged in before the daemon starts, which may own a real XInput slot.
  - If Home on wired Xbox pads matters, a follow-up could read Guide via `XInputGetStateEx` for slots *not* owned by ViGEm.
- **ViGEm pads from other apps.** Pads created by other apps (DS4Windows and similar) are still ignored when they are 045e:028e under ViGEmBus, as before. If a user relies on DS4Windows with HidHide, that pad will not be routed.
- **Check on Windows:**
  - Run the daemon with `RUST_LOG=debug`. Plug and replug a wired pad several times: it should keep the same id (`path:045e:028e:...`) and the same slot.
  - Pause a fullscreen game with Back+Start: "Change controllers" should be visibly focused at once, the d-pad and stick should move the focus, A should select and B should resume.
