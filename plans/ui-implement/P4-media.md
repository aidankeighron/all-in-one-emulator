# P4: Media page (movies + TV) with two layouts: Shelf and Continue watching

Mockups: tab 3 (Shelf) and tab 4 (Continue watching) of `mockups/v2/index.html`. Code: `mockups/v2/new/app.js`
`renderRows` (`:37-50`), `renderShelf` (`:52-61`), `paintSel` (`:62-67`), `step` media branches (`:138-144`), `act`
(`:161-167`); CSS `redesign.css:27-57`. Sample data/posters in `media.js` are **placeholders only**: the real app uses
the TMDB posters it already has. **The owner explicitly wants real movie posters in the rows layout, not spine/book
icons.**

## Data (already there)
`/api/games` media tiles (`ui/lib/media/routes.js:44-62`): `{ id, itemId, kind: 'movie'|'show', title, art (poster
URL or null), favorite, backlog, status, watched (movie), progress (movie, 0-1, only while unfinished), resume
{ updatedAt, itemId }, unwatched (show), nextItemId (show) }`.
Small server addition [sonnet] in `tiles()` for shows: `progress` of the next episode when it is half-watched and
`resumeLabel` "S2 · E4" (from `nextEpisode(s)`: `season`, `episode`), so the Continue-watching card can show the
episode tag and progress bar like the mockup. Test in `test/server-media.test.js`.

## Status colour (D9)
Pure helper `MediaHome.statusOf(tile)`:
`favorite` -> `'fav'` (gold) · movie `watched` or show with `unwatched === 0` -> `'done'` (green) · else `'new'`
(orange). Backlog: `'new'` + a small square mark *(README Q3)*. After P5, "watched" = Done (same field).
Rows: card class `data-st` as mockup `redesign.css:36-38` (border + background tint). Shelf: spine colour from
`tone(st, title)` (mockup `app.js:52-55`, deterministic hue jitter per title, so neighbouring spines differ).
Add dark-theme versions (darker tints, same hue families).

## Layout A: Continue watching rows (mockup tab 4)
- Row 1 "CONTINUE WATCHING": items with `resume`, newest `resume.updatedAt` first (`Nav.itemsIn` rule `continue`
  already sorts this way, `nav.js:19`), at most `COLUMNS` cards. Card = poster (`<img class="channel-art"
  src=tile.art>`, same `object-fit: contain` framing as game box art today, `index.html:311-318`), title,
  progress bar along the bottom (`.prog`), episode tag top-right for shows (`resumeLabel`). Hidden when empty.
- Below "MOVIES & SERIES" (+ " · page n"): all other media, `Nav.sortTiered` order, `COLUMNS` wide, as many rows as
  fit under row 1 (same tile height as Games). Paging LB/RB and the page arrows, as on Games.
- No poster (`art` null or image error): the card shows the title centred on the status-tinted card (today's
  no-art tile, `renderGames` error handler `:1979`). No generated placeholder art.
- Focus: Left/Right in a row; Down from row 1 goes to the grid (same column); Up from the grid's first row goes to
  row 1 (or the mode bubble when row 1 is empty); Up from row 1 -> mode bubble; Down from the last grid row -> dock;
  Right past the last column -> next page (as mockup `step`).

## Layout B: Shelf (mockup tab 3)
- Two shelves, "MOVIES" and "SERIES", each a horizontal row of spines standing on a board (`.shelf`, `.books`,
  `.book`, `.shelf-board`). Spine: poster thumbnail on top (`b-art` = `tile.art`, omitted if none), title running
  vertically, colour = status. Heights vary a little per title (mockup `342+(h%5)*4` px at 1080p: scale with the
  shelf height, not fixed px).
- Focused spine pulls out (`.book.focus`: wider, raised) and shows the full poster (`.b-cover`) and a title pill;
  without a poster it shows the title large on the spine colour. Hover = focus (mouse).
- Long shelves scroll horizontally keeping the focused spine visible (`scrollIntoView({inline:'nearest'})`).
- Focus: Left/Right along a shelf; Down/Up between shelves (keep the nearest x position); Up from Movies -> mode
  bubble; Down from Series -> dock; LB/RB = jump one screen of spines left/right. Empty shelf (no series): show the
  shelf with "No shows yet" and skip it in navigation.

## Actions (both layouts, same as today's media tiles)
A / Enter / click = `openGame(tile)` (`index.html:2795` -> `PlayerUI.choose`). X = `toggleFavorite(tile)` (cycles
none -> star -> backlog). Y on a show = `PlayerUI.episodes(itemId)`, on a movie = `toggleFavorite`. Keyboard: `f`/`x`/`y`,
`e` episodes (as today `:6102-6103`). Mouse path for star/backlog: the existing `.fav-star` button on rows cards
(`starHtml` `:2012`) and on the pulled-out book (top-left of the cover). No hint bar on the media page (as Games).

## Code structure
- `ui/assets/mediahome.js` (new, UMD like `nav.js`):
  pure: `statusOf`, `continueRow(items, n)`, `gridPages(items, excludeIds, cols, rows)`, `shelves(items)`,
  `moveRows(state, dir, dims) -> { state, out: null|'up'|'down' }`, `moveShelf(state, dir, counts) -> {...}`;
  DOM: `render(container, { layout, items, state, cols, rows })`, `paint(state)` (focus classes only, no rebuild),
  `itemAt(state)`. Tests: `test/mediahome.test.js` (status mapping incl. show with 0 unwatched; continue row order
  and cap; no CW row when nothing to resume; rows navigation edges; shelf up/down keeps column; empty series shelf
  skipped).
- `index.html`: when `homeMode === 'media'`, `renderPage` hands `#channel-grid`'s container to
  `MediaHome.render` (hide `#channel-grid` and the page arrows for Shelf; Rows uses its own grids + the arrows).
  `navigate(dir)`: in media mode and `zone === 'grid'`, call `MediaHome.move`; on `out:'up'` -> `zone='mode'`,
  `out:'down'` -> `zone='bottom'`. `activate`, X/Y handlers, `currentGame()` use `MediaHome.itemAt(state)`.
  `tilesKey`/`patchArt` logic: keep the "rebuild only when something changed" rule (`:1862-1903`), so the art poll
  (`loadGames` every 2.5 s while `artPending`) does not rebuild under the mouse.
  Remember `mediaState` in nav memory under `pages.media` (`{ layout, area, shelf, i, page, path }`).
- Layout setting: `ui/lib/config.js` `getMediaPrefs`/`setMediaPrefs` (`:120-127`) gain `layout: 'rows'|'shelf'`
  (default per README Q1; invalid values ignored). `GET /api/settings` already returns `media`. Page reads it at
  start (`index.html:6138` already fetches `/api/settings` into `window.mediaPrefs`) and after the Settings row
  changes it. Test in `test/server-settings.test.js` (default, set, invalid ignored, `autoplayNext` untouched).
- Settings row: Movies & shows › "Media page layout" (`P2-settings-rows.md`).

## Steps
1. [sonnet] Config + server (`layout`, show `progress`/`resumeLabel`) + tests.
2. [sonnet] `mediahome.js` pure helpers + tests.
3. [sonnet] Rows layout DOM + CSS + index.html wiring; screenshots.
4. [sonnet] Shelf layout DOM + CSS; screenshots.
5. [sonnet] Settings row; persist; switch live without reload.
6. [opus] Focus-model review across Games / Media / mode bubble / dock / Controllers page with pad + keyboard +
   mouse (`mouseLive` rule `:6011-6024`), including the art-poll rebuild.

## Acceptance checks
- Settings › Movies & shows › Media page layout switches between the two; the choice survives a restart.
- Rows: first row shows only titles in progress with a progress bar; posters are the real TMDB images when a key is
  set (owner's machine), title cards otherwise; colours gold/green/orange match favourite/watched/unwatched.
- Shelf: Movies and Series shelves, the focused spine pulls out with the full poster; colours as above.
- A opens the start sheet / player; X stars (colour turns gold immediately); Y on a show opens episodes.
- Everything works with mouse only (hover focuses, click opens, star button) and keyboard only.
- 1280×720, 1920×1080, 2560×1440: no clipped text; light and dark.
- `node --test test/mediahome.test.js test/server-media.test.js test/server-settings.test.js test/nav.test.js`.
