# Verify: run the real app with test data, screenshot it, drive it

## 1. Start the server on throw-away data (never the owner's config)
From the repo root (bash):
```bash
T=$(mktemp -d); mkdir -p $T/roms/wii $T/roms/gamecube $T/roms/switch "$T/media/Movies" "$T/media/Series" $T/cfg $T/watch
for g in "Mario Kart Wii" "Super Mario Galaxy" "Wii Sports" "Zelda Twilight Princess"; do : > "$T/roms/wii/$g.iso"; done
for g in "Metroid Prime" "Wind Waker"; do : > "$T/roms/gamecube/$g.iso"; done
for m in "Inception (2010)" "The Matrix (1999)" "Arrival (2016)" "Parasite (2019)"; do mkdir -p "$T/media/Movies/$m"; : > "$T/media/Movies/$m/$m.mkv"; done
mkdir -p "$T/media/Series/Severance/Season 1"; for e in 01 02 03; do : > "$T/media/Series/Severance/Season 1/Severance S01E$e.mkv"; done
PORT=3123 ROMS_DIR=$T/roms MEDIA_DIR=$T/media XDG_CONFIG_HOME=$T/cfg EMU_NO_DAEMON=1 node ui/server.js
```
Open `http://localhost:3123` (home) and `http://localhost:3123/?pause=1` (pause window). Empty files make fake but
listed items; validation badges on fake ROMs are expected. For more than one page of games, create 30+ files.
Progress/watched states: `POST /api/media/<itemId>/progress {positionSec, durationSec, playing:false}` (item ids from
`GET /api/media/items`). Star: `POST /api/favorites {path,itemId,status:'star'}`.
Posters need a TMDB key + network: not testable here; check the no-poster fallback and leave posters to the owner.
Kill the server when done (only the process you started).

## 2. Playwright smoke + screenshots
Write `plans/ui-implement/verify/app-shots.js` (Playwright is in `node_modules`, see
`plans/ui-redesign/screenshots/shoot.js` for the pattern). For each size 1280×720, 1920×1080, 2560×1440 and each
theme (`POST /api/settings {theme:'light'|'dark'}` before loading):
- home (Games), Controllers page (press `PageUp` from page 1), Media in both layouts (set
  `POST /api/settings {media:{layout:'rows'|'shelf'}}`), Settings home, each of the 8 section pages, the sub-pages,
  the keyboard overlay (Movies & shows › TMDB key), the Yes/No dialog (Power › Restart, then Esc!), Import, Pick a
  folder.
- Collect `pageerror` and `console.error`; fail if any.
- Keyboard drive: arrows/Enter/Escape/`[`/`]`/PageUp/PageDown through every Settings page; assert focus moves
  (`.foc` / `.selected` / `.pad-focus` changes) and Esc returns.
- Mouse drive: click every `.hintbar button` / `.chip` and assert something happened (focus, page, toast) and no
  error; click "Use this folder" in Pick a folder (P3 bug).
- Save PNGs to `plans/ui-implement/verify/shots/` (git-ignore if large) and compare by eye with the mockup (open
  `plans/ui-redesign/mockups/v2/index.html`, tick "Side by side").
Never press the real Power "Yes" in automation (it calls `/api/system/power`). Stub with
`page.route('**/api/system/power', r => r.fulfill({ json: { ok: true } }))` and likewise `/api/system/quit`.

## 3. Tests per piece (run only these unless the full suite is asked for)
| Piece | Command |
|---|---|
| P1 | `node --test test/nav.test.js` |
| P2 | `node --test test/settingsui.test.js test/server-settings.test.js test/settings-keep.test.js` |
| P3 | `node --test test/importer-*.test.js test/server-import.test.js` |
| P4 | `node --test test/mediahome.test.js test/server-media.test.js test/server-settings.test.js test/nav.test.js` |
| P5 | `node --test test/watchstate.test.js test/server-media.test.js test/netsync.test.js` |
| End | `npm test` once before the final commit |

## 4. Manual pad checklist (owner's machine, or any machine with a controller)
- Home: D-pad moves, A opens, LT/RT switches Games/Media, LB/RB pages, LB from page 1 = Controllers page, X/Y star.
- Media: both layouts, A/X/Y, Up to the bubble, Down to the dock.
- Settings: every section via tiles, LB/RB cycles sections, ◀▶ change sliders/choices (held = repeats), A toggles,
  B walks back; keyboard overlay typed with the pad (A type, X delete, Y shift, Start done, B cancel).
- Mappings from Settings, from the Controllers page, and from the pause window (in a game: Back+Start).
- Import: add, use this folder, stop watching (Yes/No), all with the pad.
