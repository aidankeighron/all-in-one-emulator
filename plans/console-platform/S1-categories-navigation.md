# S1 Categories and navigation

Status: done (built in Round 1; see 'As built' at the end). Round 1. Builder: [sonnet].
Depends on: S0 (items carry `kind` and `categoryId`). Needed by: S3 (Movies, Series, Continue watching), S10.

## Purpose

Split the home grid into categories (Wii, GameCube, Switch, later Movies and Series, plus virtual ones), with fast
controller navigation:

- **LB / RB**: previous / next page inside the current category (today's behaviour).
- **LT / RT**: previous / next category, wrapping around.
- **Dropdown at the top**: press Up from the top row of the grid to focus it, A to open, pick a category. Mouse works.
- The last page and selected item are remembered per category; the last category is remembered across restarts.
- Virtual categories: **Everything**, **Favorites** (starred), **Recently played**, **Continue watching** (shown from S3).
- The star / square / none mark is per item (S0 already stores it per item), so it works the same for games and movies.
- Adding an emulator stays config-only: a new `emulators.json` entry gives its categories automatically.

## Current behaviour (verified in `ui/index.html`, 2026-12-01)

Paging and grid:
- `allGames` holds `/api/games` as returned (already sorted by the server). `gamePages()` (line ~1541) chunks local
  games and then remote games into pages of `CHANNELS_PER_PAGE` (computed by `fitGrid()`, at least 4 x 3). Remote games
  start on their own page.
- `page` is `CONTROLLERS_PAGE` (-1, the Controllers page left of the first games page) or a games page index.
  `goPage(target)` clamps to `[-1, pageCount()-1]`, plays `page` sound, resets `selectedIndex`, calls `renderPage()`.
- `restoreSelectedGamePath(path)` re-finds the selected game after a reload; `loadGames()` uses it.
- Header: `.top-bar` > `.system-title` > `#page-title` ("Games" / "Controllers") and `#page-sub` ("page 2 of 5").
- `moveWithinMenu('up')` in the top row of the grid does nothing today. That is where the dropdown focus goes.
- Zones: `zone` is `'grid' | 'arrow-left' | 'arrow-right' | 'bottom'`; `renderFocus()` draws focus.
- `toggleFavorite(game)` cycles none -> star -> backlog -> none, re-sorts with `sortGamesList`, keeps the game focused,
  `POST /api/favorites { path, status }`.
- The pause window loads the same page with `?pause=1` (`isPauseWindow`), calls `loadGames()` and renders the grid
  code too. Category code must not break it.

Controller reading (`readPads()`, line ~5134, and `pollGamepad()`, line ~5246):
- `readPads()` returns `{ up, down, left, right, a, b, x, y, lb, rb, start, back, scroll, count, ids, pressed }` from the
  most recently used pad (or a real Wii Remote via `/api/wiimote/events`). There is **no `lt` / `rt` today**.
- With the controller daemon connected (`padDaemonConnected`) the browser reads only standard-mapping non-Nintendo
  pads, i.e. the daemon's virtual Xbox 360 pads ("Virtual Pad 1-4"). Their triggers are Gamepad API standard buttons
  6 and 7 with an analog `value`.
- Without the daemon, Nintendo pads in raw layout go through `stdPressed()`, whose `STD_OF_CODE` already maps
  `BTN_TL2 (0x138) -> 6` and `BTN_TR2 (0x139) -> 7`.
- **Triggers are already read once**: `st.scroll` uses the right stick, or `buttons[7].value - buttons[6].value` when
  the right stick is idle ("ZL / ZR for a controller with only one stick"). `padScroll()` only acts when the
  dropdown (`dd`), the sheet, or one of the overlays is open; on the bare home grid it returns early. So LT/RT on the
  home grid are free, and scrolling inside overlays must keep working.
- A, B are edge-detected (`padPrev`). Everything else is level-triggered with `lastInputTime` debounce (180 ms on the
  home grid), so a held button repeats. LT/RT need their own edge detection or one pull would skip several categories.
- Home-grid branch order (last `else if` chain in `pollGamepad`): two-Switch-pad bumper chord (Controllers page only),
  RB page+1, LB page-1, Controllers-page X/Y/B actions, X/Y toggle mark, A activate, direction navigate.
- Settings uses LB/RB to cycle tabs (`cycleTab`). Triggers are unused there.
- Wii Remote (`wiiRemoteState`): minus/plus are LB/RB; it has no triggers. Its users change category with the dropdown.
- Single sideways Joy-Con: L-side pads page with `btn(4)||btn(5)`. Which physical buttons reach standard 6/7 on a
  single sideways Joy-Con through the daemon's split mode is **not verified** (see `daemon/src/router.rs`
  `map_split_joycon_button`; the axis mapping for split mode was not read). Check by hand.

Keyboard (keydown handler, line ~5398): arrows, Enter, PageUp/PageDown (page), F/X/Y (mark), Delete/Backspace and
X/Y on the Controllers page. The README also promises **S** for Settings, but no handler for it was found; `[` and `]`
are free.

Conflicts checked:
- `ui/lib/hotkey.js` `COMBO = [6, 7]` is **Linux joystick-device numbering** (`/dev/input/js*`), where 6 and 7 are
  Back and Start on an Xbox pad. It is not the Gamepad API layout, where 6 and 7 are LT and RT. No clash; do not
  "fix" it.
- The daemon's pause chord is Back + Start (Minus + Plus) (`router.rs` `update_pause_combo_state`), and Home/Guide
  sends `HomeButtonPressed`. Neither uses the triggers.
- `ui/lib/mappings.js` maps triggers inside games (ZL/ZR, GameCube L/R). The menu ignores the pad while a game runs
  (`gameRunning`), except in the pause menu, which does not use triggers. No clash.
- The Controllers page uses LB+RB held on two Switch pads as a join/split chord. Triggers are not part of it.

## Decisions made in this spec

1. **Category list is built on the server** from `emulators.json` (plus built-in media and virtual categories) and
   sent with `/api/games`. **Filtering, sorting and paging run in the browser** from a new plain script
   `ui/assets/nav.js` that is also `require`-able by `node:test` (the static server only serves `.js` from
   `ui/assets/`). This keeps the logic testable without a DOM.
2. **Default and first-launch category is Everything**, which looks exactly like today's grid. Order:
   Everything, Favorites, Recently played, Continue watching, then emulator categories in `emulators.json` order
   (wii, gamecube, switch), then Movies, Series.
3. **Hidden when empty**: every category except Everything. Triggers and the dropdown skip hidden ones. Before S3,
   Movies, Series and Continue watching are always empty, so they never show.
4. **The Controllers page stays page -1 of every category** (LB from page 0). Triggers on the Controllers page switch
   category and land on that category's remembered page.
5. **Remote games** (from the other computer) appear in their emulator category and in Everything, after local games,
   starting on a page of their own (today's rule, per category). Favorites and Recently played never list remote games.
6. **Sorting** inside emulator categories, Everything and Favorites: today's tiers (star, square, rest, remote), then
   last played desc, then title. Recently played: last played desc. Continue watching: S3 defines it.
7. **Remembered navigation** is stored in `localStorage` key `emumenu.nav.v1` (wrapped in try/catch; works without it).
   Shape below. Not shared with other devices.
8. **Trigger press** = analog value rises above 0.6 (or the button reports `pressed`); released below 0.3. One press
   moves one category. Holding repeats after 500 ms, then every 250 ms.
9. **Keyboard**: `[` and `]` change category. `Shift+PageUp/PageDown` too.
10. **Wii Remote**: no category buttons; Up then A opens the dropdown.

## Files to touch

| File | Change |
|---|---|
| `emulators.json` | add optional `"categories"` per emulator: `[{ "folder": "wii", "name": "Wii" }, { "folder": "gamecube", "name": "GameCube" }]` and `[{ "folder": "switch", "name": "Switch" }]`. Missing names fall back to the folder name with a capital first letter. |
| `ui/lib/categories.js` | new. `buildCategories(manifest)` -> `Category[]` (pure). |
| `ui/assets/nav.js` | new. Pure browser + Node functions (UMD-style: `module.exports` when defined, else `window.Nav`). |
| `ui/server.js` | `/api/games` adds `categories` to its response (games already have `categoryId` from S0). New `GET /api/categories`. |
| `ui/index.html` | header dropdown, `gamePages()` per category, trigger input, keyboard keys, remembered pages, zone `'category'`. Load `/assets/nav.js` before the main script (next to `audio.js` and `padart.js`). |
| `ui/assets/wii-menu.css` | style for the category pill and its focus ring (`.category-pill`, `.category-pill.pad-focus`). |
| `README.md` | Controller section: LT/RT and the dropdown. Fix the existing line that says X opens Settings and Y imports (on the grid X/Y change the mark; check the bottom bar and keyboard S before rewording). |
| `test/categories.test.js`, `test/nav.test.js`, `test/server-categories.test.js` | new. |

Do not touch: `ui/lib/hotkey.js`, `ui/lib/mappings.js`, `daemon/`, the pause-menu input branches, the Settings
`cycleTab` LB/RB behaviour, the Controllers-page bumper chord.

## Data shapes

```ts
// ui/lib/categories.js output, sent in /api/games as `categories` and by GET /api/categories
type CategoriesPayload = { schemaVersion: 1; categories: Category[] };
type Category = {
  id: string;                       // 'everything' | 'favorites' | 'recent' | 'continue' | '<folder>' | 'movies' | 'series'
  name: string;                     // 'Everything', 'Favorites', 'Recently played', 'Continue watching', 'Wii', ...
  type: 'virtual' | 'emulator' | 'movies' | 'series';
  rule?: 'all' | 'starred' | 'recent' | 'continue';   // virtual only
  emulator?: string;                // emulator only
  folder?: string;                  // emulator only, lower case
  order: number;                    // 0..n, the order of the list above
  alwaysShow: boolean;              // true only for 'everything'
};

// localStorage 'emumenu.nav.v1'
type NavMemory = {
  v: 1;
  category: string;                                  // last category id
  pages: { [categoryId: string]: { page: number; path: string | null } };  // page >= 0; path of the selected item
};
```

`ui/assets/nav.js` API (all pure, no DOM):

```ts
itemsIn(categoryId: string, categories: Category[], items: Item[]): Item[]   // filtered, sorted
visibleCategories(categories: Category[], items: Item[]): Category[]          // alwaysShow or non-empty
stepCategory(visible: Category[], currentId: string, delta: 1 | -1): string   // wraps; unknown current -> first
pagesFor(items: Item[], perPage: number): Item[][]                            // local first, remote on own pages
triggerEdges(prev: { lt: boolean; rt: boolean }, values: { lt: number; rt: number }):
  { lt: boolean; rt: boolean; ltPress: boolean; rtPress: boolean }            // hysteresis 0.6 / 0.3
readMemory(storage): NavMemory; writeMemory(storage, mem): void               // try/catch inside
```

`Item` here is a `/api/games` entry: it has `categoryId`, `status`, `favorite`, `backlog`, `lastPlayed`, `remote`,
`title`, `path`.

## Implementation steps

1. [sonnet] `ui/lib/categories.js` + `test/categories.test.js`: builds the list from `emulators.json`. Test: current
   manifest gives `everything, favorites, recent, continue, wii, gamecube, switch, movies, series` with the names
   above; a fake manifest with a third emulator (`{ id: 'x', folders: ['n64'], categories: [{ folder: 'n64', name: 'N64' }] }`)
   gets an `n64` category with no code change; a folder with no `categories` entry gets a capitalised name.
2. [sonnet] `emulators.json`: add the `categories` arrays. Run `test/roms.test.js` and `test/emulatorinstall.test.js`
   (they read the manifest).
3. [sonnet] Server: `/api/games` response gets `categories: buildCategories(manifest)`; `GET /api/categories` returns
   `{ schemaVersion: 1, categories }`. Remote games get `categoryId = console` (S0 already did this; check).
   Add `test/server-categories.test.js`: categories present; every local and remote game has a `categoryId` that is in
   the list.
4. [sonnet] `ui/assets/nav.js` + `test/nav.test.js`: implement the API above. Tests:
   - `itemsIn('everything')` equals today's order for a fixture list (copy the tier rules from `sortGamesList`).
   - `itemsIn('favorites')` only `status === 'star'`, no remote. `itemsIn('recent')` only `lastPlayed > 0`, no
     remote, newest first. `itemsIn('wii')` only `categoryId === 'wii'`, remote ones last.
   - `visibleCategories` hides empty ones but keeps Everything.
   - `stepCategory` wraps both ways and skips nothing visible.
   - `pagesFor`: 13 local + 2 remote at 12 per page -> pages of 12, 1, 2.
   - `triggerEdges`: 0 -> 0.7 is a press; 0.7 -> 0.5 is not a release; 0.5 -> 0.2 releases; a second press after
     release counts.
   - `readMemory` returns defaults when storage throws.
5. [sonnet] `ui/index.html`, data side:
   - New state: `categories = []`, `categoryId = 'everything'`, `navMemory = Nav.readMemory(localStorage)`.
   - `loadGames()`: store `data.categories`; if `navMemory.category` is visible use it, else `'everything'`.
   - `gamePages()` becomes `Nav.pagesFor(Nav.itemsIn(categoryId, categories, allGames), CHANNELS_PER_PAGE)`.
     `currentGame`, `pageCount`, `itemCount`, `restoreSelectedGamePath` keep working because they go through
     `gamePages()`.
   - `toggleFavorite`: after re-sorting, if the item left the current category (unstarred in Favorites), keep
     the focus on the same index on the same page (clamped) instead of chasing the item.
   - `goPage` and every place that changes `page` or `selectedIndex` on a games page writes
     `navMemory.pages[categoryId] = { page, path }` and saves it (debounce 500 ms).
   - New `switchCategory(id)`: save memory for the old one, set `categoryId`, restore `page` from memory (clamped to
     `pageCount()-1`; if the remembered `path` is found, use `restoreSelectedGamePath`), `zone = 'grid'`,
     `Sfx.play('page')`, `renderPage()`. If currently on the Controllers page, leave it.
   - Header: replace the static `#page-title` text with a pill holding the category name and a hidden
     `<select id="category-select">` listing `visibleCategories`. `#page-sub` keeps "page N of M". On the Controllers
     page the pill reads "Controllers" and the select is disabled.
   - The pause window (`isPauseWindow`) skips the pill and memory writes.
6. [sonnet] `ui/index.html`, input side:
   - `readPads()`: add `st.ltv` / `st.rtv` analog values: for standard mapping `gp.buttons[6]?.value` and `[7]`
     (respect `heldAtStart` through `down()` for the pressed flag); for raw Nintendo pads `stdPressed(gp, 6/7) ? 1 : 0`.
     Wii Remote state: 0. Keep `st.scroll` exactly as it is.
   - `pollGamepad()`: keep `trigPrev`, run `Nav.triggerEdges` every frame (before the modal branches, so a pull that
     happens while an overlay is open does not fire later). Handle `ltPress`/`rtPress` and the hold-repeat timer
     **only** in the final home-grid branch, when `!isPauseWindow && !settingsOpen && !dd.open && !sheet.open` and no
     overlay is open. Put the trigger check before the `rb`/`lb` checks.
   - Zone `'category'`: `moveWithinMenu('up')` from the top grid row (`selectedIndex < COLS`) sets `zone = 'category'`.
     In that zone: A opens the dropdown with the existing `ddOpen(document.getElementById('category-select'))`;
     Down or B goes back to the grid; Left/Right do nothing. `renderFocus()` adds `.pad-focus` to the pill.
     On the `change` event of the select, call `switchCategory(select.value)`.
   - Keyboard: `[` / `]` and `Shift+PageUp/PageDown` call `switchCategory(Nav.stepCategory(...))` on the home grid only
     (same guard as PageUp/PageDown today).
   - Mouse: clicking the pill opens the same dropdown.
   - Page-arrow tooltips stay "(LB)"/"(RB)". Add a small hint under the pill: "LT / RT" (hidden on the Controllers page).
7. [sonnet] `README.md`: document LT/RT, Up-to-dropdown, `[`/`]`, remembered pages. Mention the Wii Remote uses the
   dropdown.
8. [sonnet] Run `npm test`. Then try it by hand (`npm run server`, open `http://localhost:3000` in Chromium with a
   gamepad, or `npm start`): see the manual checks below.
9. [sonnet] Commit `S1: categories, LT/RT and dropdown navigation`.

## Acceptance checks

Automated (`npm test`):
- `test/categories.test.js`, `test/nav.test.js`, `test/server-categories.test.js` pass.
- All existing tests pass unmodified, especially `test/server-settings.test.js` (sort order of `/api/games` must not
  change) and `test/server-library.test.js` (remote games).

By hand (write the result into HANDOFF):
1. With Wii and Switch games: first launch shows Everything, same order as before S1.
2. RT goes Everything -> (Favorites if any starred) -> (Recently played if any) -> Wii -> Switch -> wraps to Everything.
   LT goes the other way. One pull = one step; holding steps every 250 ms after a 500 ms wait.
3. LB/RB still page inside the category. LB on page 0 opens the Controllers page; RT from there lands on the next
   category's remembered page.
4. Go to Switch page 2, switch to Wii, come back: Switch page 2, same tile selected. Restart the app: the last
   category is selected.
5. Up from the top row focuses the pill; A opens the list; picking Wii switches; B closes without change.
6. Star a game in Wii: it appears in Favorites. Unstar it while in Favorites: it disappears and focus stays sensible.
7. Overlays: open the save sheet, pull the triggers: the list scrolls (as before) and the category does not change.
   Settings: LB/RB still change tabs; triggers do nothing.
8. In a game, hold Back + Start: the pause menu opens as before; triggers in the game work in the game.
9. Single sideways Joy-Con, Wii Remote and Xbox pad each checked; write down what the Joy-Con's buttons did.
10. Add a fake third emulator to a copy of `emulators.json` (folder `n64`, extension `z64`), drop a file in
    `roms/n64/`: an N64 category appears with no code change (it will not launch without a real emulator; that is fine).

## Risks

- Analog triggers that rest slightly above 0 (worn pads): the 0.6 / 0.3 hysteresis covers it; the existing resting
  offset logic covers sticks only.
- Xbox pads in non-standard mapping without the daemon report triggers as axes (2 and 5), not buttons. Not handled in
  S1 (the dropdown still works). Note it if seen.
- `localStorage` can be unavailable (private mode, cleared data): defaults apply.
- The pause window shares `index.html`: test that it still opens and shows the game title.

## Not in S1

Movies and Series contents (S3), user-defined category order or hiding (later, Settings), per-device sync of
navigation memory (never).

## As built (deviations from the spec above)

- Spec step 5 said `switchCategory` should "leave" the Controllers page; it means the Controllers page is left and the
  category's remembered page is shown (decision 4 and manual check 3). Built that way.
- The "LT / RT" hint is a small inline label next to the pill (before "page N of M"), not under it, so the top bar keeps its height.
- The select (`#category-select`) is kept invisible on top of the pill, so the existing `ddOpen` list can position itself.
- Held triggers: the first step is immediate, repeats start after 500 ms then every 250 ms. A pull made while an overlay is
  open is dropped (`homeGridActive()`), so it never fires after the overlay closes.
- When the current category becomes empty (last favorite unstarred in Favorites) the grid switches to Everything and keeps
  the toggled game selected. If the game is still in the category, focus follows it as before.
- `POST /api/favorites` from the page now sends `itemId` as well as `path` (S0 accepts both).
- Plain Xbox pads in non-standard mapping without the daemon still have no category triggers (risk listed above, unchanged).
- Automated checks run in this session (headless Chromium with a fake standard gamepad, 14 Wii + 2 GameCube + 1 Switch
  dummy files): manual checks 1, 2, 3 (partly), 4, 5, 6, 7 (settings), 8 (pause window loads) behave as written. Real pads and
  checks 9 and 10 are left for the owner.
