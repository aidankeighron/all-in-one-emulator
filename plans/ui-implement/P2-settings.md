# P2: Settings, rebuilt for a controller (mockup tab 2 › Settings)

Mockup: `mockups/v2/new/settings.js` (engine + page table, mock state `ST`), styles `redesign.css:123-180`
(`.set2`, `.s2-*`, `.r2*`, `.sw`, `.trk`, `.b2`, `.kbov`, `.kb-*`, `.kk`, `.dlg`), hint bar `.hintbar`/`.chip`
(`redesign.css:80-85`). In the comparison page use the "Settings" and "Settings sub-pages" chips.
The row-by-row wiring table is `P2-settings-rows.md`.

## 1. Structure (what the user sees)
- **Home of Settings**: 8 tiles in a 4×2 grid: Sound, Display, Controllers, Games, Movies & shows, Network, System,
  Power. Each tile: icon (mockup `ICON`), name, one-line summary from live values (`summary` in the mockup).
- **Section page**: breadcrumb bubble top-left ("Settings › Sound"), LB/RB chips top-right naming the neighbour
  sections, a title, then one row per setting. Rows are linear: Up/Down only.
- **Sub-page** (`PARENT` map): e.g. Games › Emulators. Breadcrumb has three parts; no LB/RB on sub-pages.
- **Row kinds** (mockup `row()`): `toggle` (switch + On/Off text), `slider` (‹ track ›), `choice` (‹ value ›),
  `link` (value + ›, opens a sub-page or another screen), `btns` (one or more buttons; ◀▶ moves between them),
  `text` (a field button that opens the on-screen keyboard, plus optional buttons), `info` (not focusable,
  optional status mark ✓ ! ✗ ?), `head` (group label), `note` (paragraph).
- **On-screen keyboard** (`kbHtml`): title, field, 4 rows of keys + Shift/Space/Delete/Clear/Cancel/Done.
- **Yes/No dialog** (`dlgHtml`), focus starts on No.
- **Hint bar** (bottom, every chip is a `<button>`): A <action of the focused row>, ◀ ▶ (when the row adjusts),
  B Back, LB/RB Section (section pages only); right side: build summary (today `#settings-build-summary`).

## 2. Files
- `ui/assets/settingsui.js` (new): the engine. `window.SettingsUI = { open(pageId?), close(), refresh(), get open,
  pad(st) -> waitMs, key(e) -> handled, register(pages, meta) }`. Pure parts exported for node
  (UMD like `nav.js`): `nextFocus(items, i, dir)`, `stepSlider(row, value, d)`, `stepChoice(row, i, d)`,
  `kbApply(kbState, key)`, `hintsFor(row, ctx)`. DOM: one root `<div class="screen" id="settings2" hidden>` appended
  to `body` with `z-index:57` (same as today's overlay, so the overlays that sit above Settings today still do).
- `ui/assets/settingspages.js` (new): `SettingsUI.register(PAGES, { CATS, NAME, PARENT, SUBNAME, ICON, summary })`.
  Each row: `{ k, id?, label, desc?, value?(), get?(), set?(v), act?(btnIndex), to?, btns?, show?() }`, with
  `label/desc/value/btns/show` allowed to be functions of `SM` so text updates live. Rows call the existing global
  functions of `index.html` at call time (classic scripts share globals; `const`/`let` top-level bindings like `sys`,
  `upd`, `wifiState` are reachable by name once the main script has run).
  Optional `page.enter()` hook = what to fetch when the page opens (replaces `setTab`'s per-tab loads `:3651-3660`).
- `ui/assets/redesign.css`: add the Settings classes from `redesign.css:123-180` + `.hintbar`/`.chip` + dark rules.
- Load order in `index.html`: `settingsui.js` with the other assets (`:1595-1605`), `settingspages.js` right after
  the main inline script (it registers rows that call main-script functions; registration itself touches nothing).

## 3. The settings model `SM` (D3)
Declare near `openSettings` (`:3625`): `const SM = { settings: null, sound: null, soundInfo: null, library: null,
fixit: [], movies: { hasKey: false, progress: '' }, sys: null, upd: { view: null }, wifi: null, kiosk: { checks: null,
login: null, loginOpen: false }, emuJobs: {}, idle: { action: 'off', minutes: 30 }, build: null };`
Rules:
- A function that today sets `textContent`/`style.display` on a Settings id now stores data in `SM` and calls
  `SettingsUI.refresh()` (no-op while Settings is closed). Keep its fetch, messages and toasts.
- Values shown in rows are derived from `SM` in `settingspages.js`, never read back from the DOM.
- Derived texts that today are computed inside render functions (update button label/action, Wi-Fi details lines,
  kiosk description, emulator buttons) become small pure functions returning objects, e.g.
  `updateView(upd.info, sys.data, upd.checking) -> { title, desc, descTone, btn: { label, action, disabled }, tools,
  hand, notes, failed }`. `sysUpdate` `:4010` reads `SM.upd.view.btn.action` instead of `#update-button` dataset.
- `refreshSettings()` keeps its name (called from `importui.js:261-262` via `window.refreshSettings`).

## 4. Input wiring
- `pollGamepad`: replace both Settings branches (`:5934-5943` mappings, `:5978-5987`) with the module pattern used
  for ImportUI (`:5903-5907`): `else if (SettingsUI.open) { if (now - lastInputTime > 150) { const w =
  SettingsUI.pad(st); if (w) lastInputTime = now + w; else if (dir) lastInputTime = now; } }`. Place it where the
  old `settingsOpen` branch was (after `sheet.open`), and keep overlays that open on top of Settings (pw, cf, Keys,
  Devices, Downloads, Setup, PlayerUI matches, guide) earlier in the chain, as today.
  `SettingsUI.pad(st)`: `a`, `b`, `x`, `y`, `lb`, `rb`, `start`, `up/down/left/right` (st fields as in
  `readPads`); returns waits like ImportUI (A 250, B 350, LB/RB 200, dirs 0 + repeat via `lastInputTime`).
  Left/Right on a slider repeat while held (dirs return 0 so the 150 ms debounce gives auto-repeat).
- keydown `:6090-6092`: `if (SettingsUI.open) { if (SettingsUI.key(e)) e.preventDefault(); return; }` before the
  home-grid keys. `SettingsUI.key`: arrows, Enter/Space = A, Escape/Backspace = B (Backspace only when no keyboard
  overlay), PageUp/PageDown and `[` `]` = LB/RB, `x`/`y`. While the on-screen keyboard is open: printable characters
  type, Backspace deletes, Enter = Done, Escape = Cancel, Ctrl/Cmd+V pastes (`navigator.clipboard.readText`, same as
  `pw` `:6033`), max length per row (`max`, default 128; TMDB 512).
- Mouse (mockup `click`/`hover`): hover a row or tile = focus (respect `mouseLive` `:6011` so a resting mouse does not
  steal focus); click row = A; click a button inside a `btns` row = that button; click ‹ › = left/right; click on a
  slider track = set value at that point; click a key = type it; click Yes/No; click outside the keyboard box does
  nothing. Every hint chip is a button calling `SettingsUI` with the same action name.
- `settingsOpen` (global used in many guards, e.g. `homeGridActive` `:5829`, `sysRefresh` `:3772`, `wifiRefresh`
  `:4062`) becomes a getter-backed flag kept in sync: set it in `openSettings`/`closeSettings` as today.
- `openSettings(initialTab)` keeps its signature: map old tab names to pages (`games`->`games`, `general`->`sound`,
  `mappings`-> open the Mappings overlay (step 5), `library`->`share`, `movies`->`movies`, `system`->`system`).
  Callers: `:2864`, `:3288` (emulator not installed -> should open `emulators` directly), `:4795`.
- `closeSettings()` keeps its side effects (`:5097-5108`: `ddClose`, `Sfx.play('close')`, `lastInputTime`,
  `plrLoad`, `refreshControllers`, `loadGames`) minus the mappings warning (moves with the editor).

## 5. Mappings editor (D4) [opus]
Move `<div class="tab-pane maps-pane" data-pane="mappings">` (`:1285-1293`) into a new overlay
`<div class="overlay" id="maps-overlay" style="z-index:58">` with a Wii header ("Controllers › Mappings") and a hint
bar (Close (B), Save etc. are already buttons in `#maps-actions`). Then:
- `openMaps()` `:4794` opens this overlay directly (works from the Players overlay and the pause window, without
  Settings); `closeMaps()` `:4798` closes it, keeping the unsaved-changes warning now in `closeSettings` `:5091-5096`.
- Replace `settingsOpen && settingsTab === 'mappings'` in `pollGamepad` `:5934` and keydown `:6063` with `mps.open`.
  `mpsHighlight` `:4742` selector `#settings-overlay [data-pane="mappings"]` -> `#maps-overlay`.
- `padScroll` overlay list `:5796`: add `maps-overlay`, replace `settings-overlay` with `settings2`.
- Settings › Controllers › Mappings row = `openMaps()`; B from the editor returns to Settings if Settings is open.
- Check `pauseWindowModalActive` `:5822` includes `mps.open`.
Acceptance: open Mappings from Settings, from the Controllers page (`padAction` -> `openMaps`), and from the pause
window's Players overlay; edit, try to close with unsaved changes (warning), save; dropdowns open with A and Enter.

## 6. Old ids to remove (grep each before deleting; replace reads/writes with `SM`)
`roms-dir, open-roms-dir, browse-button, folder-list, import-from-roms, media-dir, open-media-dir,
browse-media-button, import-from-media, flatpak-warning, windows-note, emulator-list, progress-<id>, btn-<id>,
open-<id>, loc-<id>, dl-<id>, switch-tuning-button, sound-desc, sound-toggle-button, sfx-volume-button,
music-volume-button, auto-controllers-button, pause-hold, pause-hold-value, theme-button, theme-desc,
launch-fullscreen-button, tmdb-state, tmdb-enter, tmdb-remove, tmdb-progress, autoplay-toggle, ffmpeg-locate,
video-checks, keys-checks, network-checks, btn-my-devices, build-version, build-number, build-date,
settings-build-summary, update-name, update-desc, update-button, update-tools, update-tools-desc, update-hand,
update-log, update-job, sys-restart, sys-sleep, sys-shutdown, sys-quit, idle-row, idle-desc, idle-action,
idle-minutes, kiosk-row, kiosk-state, kiosk-desc, kiosk-button, kiosk-job, kiosk-checks, wifi-card, wifi-section,
wifi-verdict, wifi-more, wifi-check, wifi-repair, wifi-details, wifi-fix-state, wifi-fix, wifi-job, guide-button,
legacy-sharing, share-toggle-button, share-status, share-details, share-address, share-key, remote-address,
remote-key, remote-status, settings-overlay`.
Functions that become dead: `setTab`, `TABS`, `settingsTab`, `cycleTab`, `focusables`, `firstFocusable`,
`setPadFocus` (check other users), `moveFocus`, `pressFocused`, `sysConfirm`, `renderVolume`/`volume*`/`tv*` stubs
(`:4145-4157`, grep first), `data_manual_hint`. Keep `spatialNext` (used by `pwMove` `:2404`, sheet `:3424`,
`pairMove` `:5083`). Keep `padPressAt`/`pickedWithPad` (Change folder… with a pad opens the menu's own browser).

## 7. Steps (each leaves the app working)
1. [sonnet] Engine `settingsui.js` + CSS, with a tiny demo page table (Sound only) behind
   `?settings2=1`; old overlay untouched. Node tests `test/settingsui.test.js` for the pure helpers (focus skips
   head/note/info; slider clamps and steps 0.5 for pause hold and levels `[0,.25,.5,.75,1]` for volume; choice wraps;
   keyboard Shift/Delete/Clear/max length; hints for each row kind).
2. [sonnet] `SM` model: convert render functions one section at a time (Sound, Display, Controllers, Games, Movies,
   Network, System, Power), each with its rows from `P2-settings-rows.md`. Until the switch-over the old overlay may
   show stale text; that is fine behind the flag. Commit per section.
3. [opus] Mappings overlay (§5).
4. [sonnet] Switch-over: `openSettings` opens `SettingsUI`; input wiring (§4); Yes/No dialog for power; remove the
   flag. Old overlay still in the DOM but never opened.
5. [sonnet] Delete the old overlay markup and CSS (`.set-card`, `.tab-pane`, `.settings-head`, `.settings-foot`,
   `#settings-overlay` rules: grep `index.html:18-1066` and `wii-menu.css`), dead functions (§6). `npm test`.
6. [sonnet] Screenshots of every page at 1280×720 and 1920×1080, light and dark (`VERIFY.md`).

## 8. Acceptance checks
- Every row in `P2-settings-rows.md` works by pad, keyboard and mouse, and its value survives closing and reopening
  Settings and restarting the server (where it is a saved setting).
- B walks back one level (sub-page -> section -> tiles -> closes). LB/RB on a section page cycles all 8 sections.
- The keyboard overlay takes physical typing and paste; Done saves, Cancel/B discards; a wrong TMDB key shows the
  server message in the overlay and keeps the text.
- Power rows ask Yes/No; No is focused first; B = No.
- Every hint chip is clickable and does what the pad button does.
- Overlays opened from Settings (Keys, Devices, Downloads, Setup, Fix matches, admin password, "How it works"
  guide) appear above Settings and return to it. Note: `#guide-overlay` is `z-index:55` today, below Settings
  (57): raise it to 58.
- No text clipped at 1280×720; light and dark both readable.
