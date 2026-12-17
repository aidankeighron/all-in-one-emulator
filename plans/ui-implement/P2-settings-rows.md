# P2 rows: every current setting -> new page and row -> real handler

Line numbers are `ui/index.html` unless named. "Old" = where it is in today's six-tab overlay (`:1155-1488`).
`SM.x` = the settings model (P2 §3). Kinds as in P2 §1. Mockup page table for wording: `mockups/v2/new/settings.js`
`PAGES` (its values are mock; use the real ones below). Every row must exist; rows marked *(cond)* show only when
the condition holds (row `show()`).

## Sound (old: Sound & controls › Menu audio `:1212-1241`)
| Row | Kind | Value from | Change / action |
|---|---|---|---|
| Menu sounds; desc "Built-in Wii-inspired audio" or "Using your custom sound pack" | toggle | `Sfx.settings.enabled`; desc from `Sfx.load()` info (`renderSound` `:5276`) | `toggleSound()` `:5298` |
| Effects volume | slider, steps `[0,.25,.5,.75,1]` shown as % | `Sfx.settings.sfxVolume` | new `setVolume('sfxVolume', v)` = `saveSound({ sfxVolume: v })` + `Sfx.play('select')`; A = `cycleVolume('sfxVolume')` `:5304` |
| Music volume | slider, same steps | `Sfx.settings.musicVolume` | `setVolume('musicVolume', v)`; A = `cycleVolume('musicVolume')` |
Tile summary: "Menu sounds on · effects 75%".

## Display (old: Controllers & Look `:1264-1281`)
| Theme; desc "Follows this computer's setting (now light)." / "Always dark." | choice System/Light/Dark | `themeChoice` | refactor `cycleTheme` `:5128` into `setThemeChoice(choice)` (applyTheme + `saveApi('/api/settings',{theme})`); ◀▶ steps |
| Launch in full screen (Yes/No) | toggle | `SM.settings.launchFullscreen !== false` | `toggleLaunchFullscreen()` `:5330`, reading `SM` not the button text |

## Controllers (old: Controllers & Look `:1245-1263`, Mappings tab `:1285`)
| Auto-configure before launch | toggle | `SM.settings.autoControllers` | `toggleAutoControllers()` `:5318` (read `SM`) |
| Pause hold; value "1.5 s" / "no wait" (`holdText` `:5142`) | slider 0-2 step 0.5 | `SM.settings.pauseHold` | `saveApi('/api/settings',{pauseHold})` (from `:5152-5155`), `Sfx.play('select')`; on error toast |
| Mappings; desc "Wii, GameCube and Switch controller layouts" | link | – | `openMaps()` (P2 §5) |

## Games (old: Games tab `:1155-1208`)
| Switch keys and firmware; value = worst status of fixit `keys`,`firmware` ("Ready" / "Not set up") | link -> `keys` | `SM.fixit` | – |
| ROMs folder; desc = path + "Console folders: wii · gamecube · switch" (from `data.emulators[].folders`) | btns Open folder / Change folder… | `SM.settings.romsDir` | `openDataFolder('roms')` `:5504`; `browseRomsDir()` `:5511` -> refactor `saveRomsDir(dir)` to take the path (today reads `#roms-dir`) |
| Emulators; value "All installed" / "n not installed" | link -> `emulators` | `SM.settings.emulators` | – |
| Import…; desc "Watched folders and new files" | link | – | `openImportFromSettings()` `:5527` |
| *(P3, if README Q2 = yes)* Sort recognised files automatically | toggle | `SM.settings.import.autoSort` | POST `/api/settings` `{ import: { autoSort } }` (P3) |

Sub-page **keys** ("Switch keys and firmware", old `:1156-1164`):
note "Switch games need your console's keys and firmware…"; btns **Open** = `closeSettings(); KeysUI.show()`;
one `info` row per fixit check with id `keys`, `firmware` (mark from `status`: ok ✓ / warn ! / fail ✗ / unknown ?,
desc = `message`), as `btns` with the check's fix button when `c.fix` (`fixitRun(c.fix.action)` `:3725`, which
handles `open:keys`); btns **Check again** = `fixitLoad()`.

Sub-page **emulators** (old `:1194-1207`, built in `refreshSettings` `:5218-5270`):
- *(cond: `!SM.settings.flatpak` and not manual)* note "Needs Flatpak: run sudo apt install flatpak, then reopen the menu."
- *(cond: `SM.settings.manual`, Windows)* btns "Install, unzip into the emulators folder, or Locate the
  executable." **Open folder** = `openFolder(SM.settings.emulatorsDir)`.
- One row per emulator: label = name, desc = state + folders (or path on Windows), plus live job line from
  `SM.emuJobs[id]` (today `#progress-<id>`). Buttons, same rules as today:
  Linux: **Open** (if installed) = `openEmulator(emu)`; **Install** / **Remove** = `runEmulatorJob(emu, …)`
  (disabled without flatpak). Windows: **Open**, **Install** (installable, not installed), **Remove** (menuInstalled),
  **Website**/**Download** (`openLink(emu.download)`), **Locate** (`locateEmulator(emu)`).
  `runEmulatorJob` `:5416` writes progress into `SM.emuJobs[emu.id] = { busy, line }` instead of the DOM.
- Smoother Switch games | toggle | `SM.settings.switchTuning !== false` | `toggleSwitchTuning()` `:5309` (read `SM`).

## Movies & shows (old: Games › Movies folder `:1180-1192`, Movies tab `:1295-1320`)
| Movies and shows folder; desc = path | btns Open folder / Change folder… | `SM.settings.mediaDir` | `openDataFolder('media')`; `browseMediaDir()` `:5519` -> `saveMediaDir(dir)` |
| Import… | link | – | `openImportFromSettings()` |
| TMDB key; desc as `moviesRefresh` `:3689` | text (field shows "Key saved" or "Not set"), extra btn **Remove key** *(cond: has key)* | `SM.movies.hasKey` | field: keyboard overlay, `max: 512`, submit = POST `/api/media/tmdb/key` (body of `tmdbEnterKey` `:3695-3705`; on error keep the overlay open with the message); Remove = `tmdbRemoveKey()` `:3707` |
| Posters and episode names; desc = progress text (`tmdbFetch` `:3754`) | btns Fetch posters now / Fix matches | `SM.movies.progress` | `tmdbFetch()`; `PlayerUI.matches()` |
| Autoplay next episode | toggle | `window.mediaPrefs.autoplayNext` | `toggleAutoplay()` `:3758` |
| *(P4)* Media page layout; desc "Continue watching: posters in a grid. Shelf: Movies and Series shelves." | choice Continue watching / Shelf | `SM.settings.media.layout` | POST `/api/settings` `{ media: { layout } }`, then `renderPage()` |
| *(P5)* Mark as Done automatically; desc "Just before the credits. You can always mark by hand." | toggle | `SM.settings.media.autoDone !== false` | POST `/api/settings` `{ media: { autoDone } }` |
| Video checks; value = count of non-ok checks ("2 notes" / "All good") | link -> `videochecks` | `SM.fixit` | – |
| About movie data; value "TMDB" | link -> `about` | – | – |

Sub-page **videochecks** (old `:1314-1319`): btns **Check again** = `fixitLoad()`, **Locate ffmpeg…** *(cond:
`window.electronAPI && electronAPI.pickFile`)* = `locateFfmpeg()` `:3738`; one info/btns row per fixit id in
`FIX_GROUPS['video-checks']` (`:3712`) with fix buttons.
Sub-page **about** (old `:1311-1313`): note "This product uses the TMDB API but is not endorsed or certified by
TMDB."; btns **themoviedb.org: Open** = `openLink('https://www.themoviedb.org')`.

## Network (old: System › My devices `:1324-1333`, Wi-Fi `:1412-1437`, Game library tab `:1440-1488`)
| My devices; desc "Link your own computers and phone…" | btns Open My devices / Downloads | – | `closeSettings(); DevicesUI.show()`; `closeSettings(); DownloadsUI.show()` |
| Network checks; value = worst status | link -> `netchecks` | `SM.fixit` | – |
| Share games between computers | link -> `share` | `SM.library` | – |
| *(cond: not win32)* Wi-Fi; desc = verdict text (tone warn/bad) + job line | btns Details / Check / Repair ("Repairing…" when busy, disabled) | `SM.wifi` | Details -> sub-page `wifidetails`; `wifiRefresh(true)`; `wifiRepair()` |
| *(cond: not win32)* Keep Wi-Fi working after sleep; value On/Off | btns Turn on / Remove | `SM.wifi.sleepFix` | `wifiSleepFix()` |
Sub-page **netchecks**: btns Check again = `fixitLoad()`; rows for ids `netd, secrets, relay, peers, clock`.
Sub-page **wifidetails**: one `note` with the lines built today in `renderWifi` `:4082-4088` (make a pure
`wifiLines(d)`); right stick scrolls (`padScroll`).
Sub-page **share** (old Game library tab):
- btns "Share games between computers: How it works" = `openGuide()` (raise `#guide-overlay` above Settings).
- note "Legacy sharing (old). Replaced by My devices. Still works until a later update removes it."
- head "Host · Share this computer"; *(cond: `SM.library.sharing.enabled`)* toggle "Share this computer's games" =
  `toggleShare()` `:3591` (today the button is hidden when sharing is off: keep that rule); info "Status" =
  `share-status` text (`:3578`); *(cond: enabled)* info Address (`:3574-3576` rule), btns "Access key: <key>" **New key**
  = `newShareKey()`.
- head "Client · Get games from another PC"; text "Host address" (keyboard, placeholder "e.g. 192.168.1.20:8765") with
  btn **Test**; text "Access key" (secret, shows dots) with btn **Save**; info status line (`:3582-3584`).
  Refactor `saveRemote`/`testRemote` `:3604-3623` to take `(address, key)` from `SM.library.draft` instead of inputs.

## System (old: System › Software & Build `:1334-1375`, Kiosk `:1397-1410`)
| note "Version v1.7.1 · Build #95 (abc123) · <date>" | note | `SM.build` (`renderBuildInfo` `:3877` -> model) | – |
| Updates; title/desc/button from `updateView()` (P2 §3; logic of `renderUpdate` `:3916` and `renderPackagedUpdate` `:3943`) | btns [Check / Update / Download / Try again / Open download page] | `SM.upd.view` | `sysUpdate()` `:4005`; page `enter()` = `updateAutoCheck()` `:3998` (as `setTab('system')` did) |
| *(cond: view.notes or failed job)* What is new / error text | note | `SM.upd.view.notes` | – |
| *(cond: view.tools)* Update trouble? | btns Download by hand *(cond: view.hand)* / Show log / Copy log | – | `updateByHand()`; Show log -> sub-page `updatelog` (note with `await updateLogText()`); `updateCopyLog()` (fallback: open `updatelog` and toast "Select the log and copy it") |
| First-run setup | btns Open | – | `closeSettings(); SetupUI.show()` |
| Kiosk mode; desc + job line (`renderSystem` `:3782-3796` -> model) | btns Turn on / Turn off ("Working…", disabled when busy or `!canStart`); hidden button + "Not available" when unsupported | `SM.sys.kiosk` | `sysKiosk()` `:4032` |
| *(cond: kiosk checks)* "The encrypted disk still asks for its passphrase at start." | note | `SM.kiosk.checks.encrypted` | – |
| *(cond, one per Wi-Fi)* "Wi-Fi “name” may not connect at start." | btns Fix | `SM.kiosk.checks.wifi[i]` | `kioskWifi(i)` (read the name from `SM`, not `dataset.wifi`) |
| *(cond: kiosk on and login info)* Sign-in problems? | link -> `kiosklogin` | `SM.kiosk.login` | – |
Sub-page **kiosklogin**: info rows from `loginNotes` `:3822-3834` (sign-in screen, automatic sign-in, NVIDIA+Wayland,
encrypted home, last 3 log lines); btns **Repair** = `kioskRepair(false)`, **Repair with Xorg** *(cond: gdm + wayland)*
= `kioskRepair(true)`. Drop `loginOpen` toggling (the sub-page replaces it).
Page `enter()` = `sysRefresh()` then (not win32) `wifiRefresh(false)`, plus `updateAutoCheck()`.

## Power (old: System › Power `:1377-1395`)
| Restart | btns Restart | – | Yes/No "Restart the computer?" -> `sysPowerNow('restart')` (body of `sysPower` `:4131` without `sysConfirm`) |
| Sleep | btns Sleep | – | "Put the computer to sleep?" -> `sysPowerNow('sleep')` |
| Shut down | btns Shut down | – | "Shut the computer down?" -> `sysPowerNow('shutdown')` |
| Close menu | btns Close menu | – | "Close the menu?" -> `sysQuitNow()` (body of `sysQuit` `:4159`) |
| When idle; desc "A controller wakes it." / "The power button wakes it." / "" | choice Off / Screen off / Sleep | `SM.idle.action` | `setIdle({...SM.idle, action})` = `renderIdle`+`saveApi('/api/settings',{idle})` (from `idleCycle` `:5169`) |
| *(cond: action ≠ off)* After | choice 10 / 15 / 30 / 60 min | `SM.idle.minutes` | `setIdle({...SM.idle, minutes})` |
Note: the mockup's "Off / Sleep / Shut down" idle options are wrong; the server accepts `off|screen|sleep`
(`config.IDLE_ACTIONS`) and minutes `config.IDLE_MINUTES`. Use those.

## Tile summaries (Settings home)
Sound "Menu sounds on · effects 75%"; Display "Theme: System · full screen yes"; Controllers "Auto-configure on ·
pause hold 1.5 s"; Games "Switch keys missing" / "Ready" (from fixit) ; Movies & shows "TMDB key set/not set";
Network "Wi-Fi connected" (verdict) or "My devices"; System "v1.7.1 · Up to date"; Power "Restart · Sleep · Shut down".
Show "…" until the data has arrived; never block opening.

## What `openSettings` loads (replaces `setTab` loads `:3651-3660`)
On open, in parallel, no await before showing: `refreshSettings()` (GET `/api/settings` + `Sfx.load()` +
`refreshLibrarySettings()`), `moviesRefresh()`, `fixitLoad()`, `sysRefresh()` (light: GET `/api/system`).
On entering System: `updateAutoCheck()`; on entering Network (not win32): `wifiRefresh(false)`.
The polls in `sysRefresh` `:3772` / `wifiRefresh` `:4062` keep using `settingsOpen`.
