# UI implement: build the approved v2 mockups into the real app

## Goal
Put the approved v2 mockups (`plans/ui-redesign/mockups/v2/`, open `index.html`; source in `new/`) into the real
app, keeping every existing function working:

1. **Games home** (mockup tab 2): header bubble `Games` / `Media` with an `LT / RT` key icon (replaces the
   Games/Movies/Series category pill + dropdown), 6-column grid (more columns/rows on bigger screens), no hint bar on
   home, clock margin, Controllers page left of page 1, dock Refresh / Import / Settings. Only existing functions: no
   search, no random.
2. **Settings** (mockup tab 2, Settings): 8 big tiles -> short pages of big rows -> sub-pages; on-screen keyboard;
   Yes/No dialog; clickable hint bar; LB/RB between sections. Every current setting keeps working, wired to the real
   handlers and APIs.
3. **Import**: one screen = "+ Watch another folder…" + watched-folders list with Stop watching; the folder picker
   gets a real, clickable "Use this folder" button (today X-only, `ui/assets/importui.js:222`).
4. **Media page** (movies + TV) with two layouts, switched by a new Settings row and persisted: **Shelf** (tab 3)
   and **Continue watching rows** (tab 4, with the real TMDB posters, not spines/book icons). Status colours:
   gold = starred, green = watched, orange = not watched.
5. **Auto-Done** for movies/episodes (`plans/ui-redesign/specs/S-auto-done.md`).

Standing rules: controller first, but mouse and physical keyboard fully supported; everything clickable; every hint
item is a button that runs the same function as the pad.

## Files in this plan
| File | Piece |
|---|---|
| `HANDOFF.md` | Ordered checklist, verification per step, what not to touch |
| `P1-games-home.md` | Piece 1 |
| `P2-settings.md` | Piece 2: engine, model, input, removal of the old overlay |
| `P2-settings-rows.md` | Piece 2: every old setting -> new page/row -> real handler (the wiring table) |
| `P3-import.md` | Piece 3 |
| `P4-media.md` | Piece 4 |
| `P5-auto-done.md` | Piece 5 (points at the existing spec, with deltas) |
| `VERIFY.md` | How to run the app with test data, Playwright smoke script, manual pad checklist |

## Current state (where things live today)
- `ui/index.html` (6,152 lines): CSS `:18-1066`, markup `:1069-1593`, one big script `:1606-6150`.
  - Home: grid sizing `fitGrid` `:1841`, `TILE_W/H` `:1610`, `renderPage` `:1896`, `renderGames` `:1927`,
    categories `switchCategory`/`categoryStep`/`syncCategoryHeader` `:1760-1807` (+ dropdown `ddOpen` on the pill),
    focus zones `grid|arrow-left|arrow-right|bottom|category` (`ensureValidFocus`/`renderFocus`/`moveWithinMenu`
    `:2662-2780`, `activate` `:2785`, `openGame` `:2795`), Controllers page = `page === -1` (`renderControllers`
    `:2125`, hints `padHints` `:2189`).
  - Settings overlay markup `:1139-1498` (six tabs `:1146-1151`); logic: `openSettings`/`setTab` `:3626-3681`,
    movies `:3684-3762`, system/update/kiosk/wifi/power `:3765-4163`, library sharing `:3567-3623`,
    mappings editor `mps*` `:4619-4800`, `closeSettings` `:5090`, theme `:5116`, pause hold `:5143`, idle `:5161`,
    `refreshSettings` `:5190`, sound `:5276-5307`, toggles `:5309-5342`, spatial focus `:5348-5412`,
    emulators/folders `:5416-5530`.
  - Input: `pollGamepad` `:5832` (one branch per open screen; settings at `:5934` and `:5978`), keyboard `:6027`.
  - The same page runs as the **pause window** (`?pause=1`, `isPauseWindow` `:4228`): no home grid there, but the
    Players overlay can open the Mappings editor (`openMaps` `:4794` -> `openSettings('mappings')`).
- `ui/assets/nav.js`: pure grid/category/memory helpers (tested by `test/nav.test.js`). Pattern to copy for new pure
  helpers (UMD: `module.exports` in node, `window.X` in the page).
- `ui/assets/importui.js`: three tabs Review / Watched folders / Recent imports, folder browser `S.browse`.
- Server: `/api/games` returns games + media tiles (`ui/lib/media/routes.js:44-62`: `kind`, `art` = TMDB poster URL or
  null, `favorite`, `backlog`, `watched` (movies), `unwatched` (shows), `progress`, `resume`); settings
  `GET/POST /api/settings` `ui/server.js:1983-2020`, media prefs in `ui/lib/config.js:120-127`.
- No UI tests exist; `npm test` is node unit/server tests only.

## Decisions and why
- **D1 Order** (each step leaves the app working): P1 Home -> P2 Settings -> P3 Import -> P4 Media -> P5 Auto-Done.
  Settings before Media so the layout switch lands as a row of the new Settings. P5 is server-side and independent:
  it can be done at any point (even in parallel).
- **D2 New code goes in new asset files**, not into `index.html` (already 6k lines): `ui/assets/redesign.css`
  (ported from `mockups/v2/new/redesign.css`, plus dark-theme rules), `ui/assets/settingsui.js` (generic engine),
  `ui/assets/settingspages.js` (the page table, calling the existing global functions), `ui/assets/mediahome.js`
  (media layouts). Pure helpers in them use the `nav.js` UMD pattern so they get node tests.
- **D3 Settings keep their logic, lose their DOM.** Every `render*` function that writes into old element ids
  (`renderSystem`, `renderUpdate`, `renderWifi`, `renderLibrary`, `renderSound`, `renderIdle`, `moviesRefresh`,
  `fixitLoad`, `refreshSettings`, `renderBuildInfo`, `kioskChecks`, `runEmulatorJob`) is changed to write a plain
  model object `SM` and call `SettingsUI.refresh()`. Fetch/POST code and messages stay as they are. Action functions
  that read DOM state (e.g. `toggleSwitchTuning` reads the button text, `saveRomsDir` reads the input) read `SM`.
- **D4 Mappings editor is re-hosted, not redesigned**: it moves out of the settings overlay into its own full-screen
  overlay `#maps-overlay`, opened from Settings › Controllers › Mappings and from `openMaps()` (Players / pause
  window). Same behaviour, same code, new container. [opus] because it touches the pause window and input routing.
- **D5 One on-screen keyboard** (mockup style, in `settingsui.js`) for TMDB key, host address and access key. It
  takes physical typing, Backspace, Enter, Esc and Ctrl+V paste (TMDB v4 tokens are ~200 chars). The existing
  `askPassword` overlay stays for the administrator password and Wi-Fi passwords (used outside Settings too).
- **D6 Yes/No dialog** (mockup) replaces the "press again" double-press for Restart / Sleep / Shut down / Close menu
  (`sysConfirm` `:4119`). Focus starts on **No**.
- **D7 Home modes**: `homeMode = 'games' | 'media'` replaces stepping through categories. The server categories
  stay as they are (other code uses `categoryId`); Media = movies + series together. Nav memory gets an additive
  `mode` field (`emumenu.nav.v1` stays readable).
- **D8 Media layout setting** stored server-side next to `autoplayNext`: `config.media.layout = 'rows' | 'shelf'`
  (GET/POST `/api/settings` `media` object). Row lives in Settings › Movies & shows.
- **D9 Status colour is computed in the page** from the tile: `favorite` -> gold; watched (movie `watched`, show
  `unwatched === 0`) -> green; everything else (incl. backlog) -> orange. Posters are the existing `tile.art`
  (`/api/media/art/:id`, TMDB); no art -> title card in the status colour (no placeholder art, no spine icons).
- **D10 No font work, no global token rewrite in this round**: only the mockup's layer (`redesign.css`) is added.
  The earlier design-system plan (`plans/ui-redesign/specs/S-settings-redesign.md` steps 1-2, 6-7) is superseded
  by the mockups for Settings and stays optional for later.

## Risks
- **Hidden coupling to old Settings ids.** Many functions write to ids inside `#settings-overlay`; other files call
  `refreshSettings` (`importui.js:261`). Grep every id before deleting markup; the list is in `P2-settings.md` §6.
- **Mappings + pause window**: `settingsTab === 'mappings'` is checked in `pollGamepad` (`:5934`), the keydown
  handler (`:6063`) and `closeSettings` (`:5091`). Re-hosting must keep the unsaved-changes warning and the dropdown
  (`ddOpen`) behaviour. [opus]
- **Dark theme**: the mockups are light only. Every new class needs a `:root[data-theme="dark"]` rule (copy the
  pattern from `ui/assets/wii-menu.css:213`). Check both themes in screenshots.
- **Window sizes**: mockups are 1920×1080 fixed; the app resizes. Grid/shelf/rows must be checked at 1280×720,
  1920×1080 and 2560×1440.
- **Posters cannot be checked offline** (TMDB needs a key + network). Verify the no-art fallback here; the owner
  checks posters on his machine. Never ship generated placeholder posters.
- **Import auto-sort moves files without a press** (if Q2 = yes): must keep the journal/undo, never auto-trash, and
  wait for stable file sizes. [opus] safety review.
- **Gamepad paths can't be driven by Playwright.** Keyboard and pad call the same dispatchers; pad branches are
  checked by code review and the manual checklist in `VERIFY.md`.

## Open questions (recommended answer first)
1. **Default media layout** for new and existing installs: **Continue watching rows** (posters, same feel as Games);
   alt: Shelf.
2. **Import without the Review tab**: files the classifier is sure about are moved automatically after each scan
   (journaled, undo in the toast), and a **"Needs you (n)" section** appears under the folder list only when some file
   can't be placed (Games / Movies / TV / Skip / Trash as visible buttons); alt: keep Review as a row
   "Waiting for you (n)" that opens today's review list with its manual Start step.
3. **Backlog on media** (colours replace marks): **orange plus a small square mark** on the card / pulled-out book,
   so Backlog stays visible; alt: no mark (backlog looks like any unwatched title).
4. **Media with no movies or shows**: **bubble still switches; Media shows an empty card with an "Import…" button**;
   alt: hide the bubble's Media option until there is media (today's rule for empty categories).
5. **Auto-Done rule**: **the runtime-scaled window from `S-auto-done.md`** (movies: last clamp(10 %, 7-15 min);
   episodes: last clamp(5 %, 45 s-3 min); 80 % floor; half the film actually played), with a Settings toggle
   (default on); alt: plain 90 %.
6. **Background import scans** every 10 minutes while idle: **not in this round** (scan when Import opens, as today); alt: add it now (`S-import-simplify.md` step 2).

## Owner answers (final)
Defaults accepted for Q1-Q5. Favorites and Backlog stay (gold star / backlog mark). Q6 changed: **scan watched folders
once on app load** (and when Import opens), no timer. Review tab is removed: sure files are auto-sorted (Q2 yes),
unplaceable ones appear in "Needs you".
