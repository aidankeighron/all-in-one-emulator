# P1: Games home (mockup tab 2)

Mockup: `plans/ui-redesign/mockups/v2/new/new.html` + `redesign.css` (lines 1-25) + `app.js` (`renderGames`,
`step`, `act`). Compare with `cur/home.html` (today). Open `mockups/v2/index.html`, tab "2 · New: Games".

## What changes (and what does not)
| Mockup item | Real code today | Change |
|---|---|---|
| Header bubble `GAMES` / `MEDIA` + `LT / RT` key | `index.html:1072` `.system-title` with `#category-pill`, `#page-title`, hidden `<select id="category-select">`, `#category-hint`, `#page-sub`; dropdown opened on mousedown `:1798-1807`; `syncCategoryHeader` `:1783` | Replace with `<button class="mode-bubble" id="mode-bubble"><span id="mode-name">Games</span><kbd class="kc">LT / RT</kbd></button>` (mockup `new.html:13`). Click = toggle mode. No dropdown. Keep `#page-sub` ("page 2 of 3") after the bubble, small. Pause window: bubble shows "Games", no `kbd`, not clickable (today: `isPauseWindowEarly` check `:1800`). |
| LT / RT switch Games <-> Media | `categoryStep(±1)` via `trigStep` in `pollGamepad` `:5992`; keys `[` `]` and Shift+PgUp/PgDn `:6098-6099` | Same inputs call `toggleMode()`. |
| 6 columns, more on big screens | `fitGrid` `:1841`, `TILE_W=300, TILE_H=190, GRID_GAP=18` `:1610`, cols clamp 4-8, rows 3-6 | New rule (below). |
| No hint bar on home | `padHints` `:2189` already shows hints only on the Controllers page | Keep. Controllers page keeps its clickable hints (mockup `app.js:28`). |
| Clock margin | `.bottom-bar` / `.center-time` in `index.html` CSS + `wii-menu.css` | Port `redesign.css:16-19` (bar 120 px, time `align-self:flex-end; padding-bottom:17px`, wings `margin-top:6px`) and the dock path `d` with 38 instead of 46 (`index.html:1099-1100`, mockup `new.html:20-21`). |
| Controllers page left of page 1 | exists: `page === CONTROLLERS_PAGE (-1)`, LB from page 0 | Keep. In Media mode there is no Controllers page (LB on the first media page does nothing). |
| Dock: Refresh / Import / Settings | exists: `#bb-rescan`, `#bb-import`, `#bb-settings` `:1104-1136` | Keep ids and handlers; only spacing from `redesign.css`. |
| Star button on tiles (X/Y) | `starHtml` `:2012` | Keep. |

Not in scope: search, random, sort chips, density setting.

## New state and helpers
- `index.html` script top (`:1606-1637`): add `let homeMode = 'games';` (`'games' | 'media'`).
- `ui/assets/nav.js`: add pure `itemsForMode(mode, categories, items)`:
  `games` -> `itemsIn('games', …)`; `media` -> `sortTiered(items.filter(g => g.kind === 'movie' || g.kind === 'show'))`.
  Memory: `readMemory` keeps accepting old objects; add optional `mode` (`'games'|'media'`, default `'games'`).
  Export both. (P4 replaces the media grid with its layouts but keeps this helper for paging/counting.)
- `gamePages()` `:1661` -> `Nav.pagesFor(Nav.itemsForMode(homeMode, categories, allGames), CHANNELS_PER_PAGE)`.
- `toggleMode()` replaces `switchCategory`/`categoryStep` for the home: `rememberNav()`; flip `homeMode`; set
  `categoryId = homeMode === 'games' ? 'games' : 'movies'` (keeps code that reads `categoryId` sane); restore
  remembered page/path from `navMemory.pages[homeMode]`; `page = Math.max(page, 0)` (never land on Controllers);
  `zone = 'grid'`; `Sfx.play('page')`; `renderPage()`.
- `rememberNav`/`applyRemembered` `:1734-1758`: key pages by `homeMode`, store `navMemory.mode`.
- `loadGames` `:1709`: the "category vanished" fallback becomes "if `homeMode === 'media'` and there is no media and
  README Q4 = hide, go back to games"; with Q4 = keep (recommended) nothing changes.
- Focus zone `'category'` is renamed `'mode'`: `ensureValidFocus` `:2665`, `renderFocus` `:2675` (add
  `pad-focus` to `#mode-bubble`), `moveWithinMenu` up from the top row `:2753`, `activate` `:2789` -> `toggleMode()`,
  B in zone mode `:5995` stays (back to grid). Delete the dropdown path for the pill (`ddOpen(category-select)`);
  `dd*` functions stay (Mappings/Players selects use them).
- `syncCategoryHeader` -> `syncModeHeader()`: sets `#mode-name` to `Games`/`Media`, `Controllers` on page -1.
- `pollGamepad` `:5992`: `categoryStep(d)` -> `toggleMode()` (direction ignored: two modes).
- keydown `:6098-6099`: `]`, `[`, Shift+PgDn/PgUp -> `toggleMode()`. Also accept `1`/`2` (mockup keys) only if they
  do not clash: grep the handler first; `1`/`2` are unused today -> add.

## Grid sizing rule
At 1920×1080 the grid must be exactly 6×4 (mockup). Replace `TILE_W/TILE_H/GRID_GAP` and the clamps in `fitGrid`:
```
GRID_GAP = 14; MIN_TILE_W = 270; MIN_TILE_H = 200;
cols = clamp(floor((w + GAP) / (MIN_TILE_W + GAP)), 6, 10)
rows = clamp(floor((h + GAP) / (MIN_TILE_H + GAP)), 4, 7)
```
`renderPage` `:1910-1913` sets `gridTemplate*`; drop the `maxWidth = COLUMNS*420` / `maxHeight = rows*300` caps (the
mockup grid fills the area: `redesign.css:12-14`, container padding `4px 92px 12px`). Expected: 1280×720 -> 6×4
(small tiles), 1920×1080 -> 6×4, 2560×1440 -> 8×5. Measure `w`/`h` the way `fitGrid` already does. The Controllers
page keeps 4 columns (`cols()` `:1613`). `BOTTOM_BUTTONS` column mapping (`bottomColumn` `:1614`) still works.

## CSS
Create `ui/assets/redesign.css`, linked in `index.html` right after `wii-menu.css` (`:1067`). Port from
`mockups/v2/new/redesign.css`: `.mode-bubble` (6-9), `kbd.kc` (10-11), `.grid-container`/`.wii-grid` (12-15, but
without the fixed `.g6` 6×4 template: JS sets it), bottom bar (16-19), `.pf`-style focus as
`#mode-bubble.pad-focus` using the existing focus look. Do **not** port `html,body{width:1920px;height:1080px}` or
`overflow:hidden` (mockup-only). Add dark-theme rules for `.mode-bubble` and `kbd.kc` (pattern:
`wii-menu.css:213`). Remove the CSS of `#category-pill`, `.category-pill`, `#category-hint` once unused.

## Steps
1. [sonnet] `nav.js`: `itemsForMode`, memory `mode`; extend `test/nav.test.js` (mode lists; old memory object
   without `mode` still reads; `mode` survives write/read).
2. [sonnet] Markup + CSS: bubble, `redesign.css`, dock path, clock margin.
3. [sonnet] JS: `homeMode`, `toggleMode`, zone `'mode'`, inputs, remembered mode, `fitGrid` rule.
4. [sonnet] Grep for leftovers: `category-select`, `category-pill`, `category-hint`, `page-title`, `categoryStep`,
   `switchCategory` (keep `switchCategory` only if still called, e.g. `toggleFavorite` `:2099`: replace that call
   with "if the mode now has no items, stay on an empty page" behaviour).

## Acceptance checks
- 1920×1080: 6×4 tiles, bubble top-left reads GAMES with an `LT / RT` key, no hint bar, clock sits 17 px above the
  bottom edge, dock buttons work by click / A.
- 1280×720 and 2560×1440: no clipped tiles; 2560 shows more columns/rows.
- LT/RT (pad), `[` `]` (keys), click on the bubble: Games <-> Media; in Media the grid shows only movies and shows.
  Reload the page: the same mode/page/tile is selected.
- Up from the top row focuses the bubble; A / Enter / click toggles; Down returns to the grid.
- LB from page 1 in Games opens the Controllers page; its hints are clickable; RB returns.
- Pause window (`/?pause=1`): bubble is inert, nothing throws in the console.
- `node --test test/nav.test.js` green; `npm test` green.
