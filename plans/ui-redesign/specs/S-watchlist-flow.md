# S-watchlist-flow: what to watch next, without the maze

## Interpretation (open question README Q3)
The app has no screen called "watchlist". The owner's "watchlist flow is confusing" most likely means the path a
movie or show goes through: **Backlog mark → open title → start sheet → episode sheet → resume / mark watched**,
plus the fact that "watched" is invisible on the home grid. This spec treats it that way. If the owner meant
something else (e.g. a real "Watch later" list), only section 3 changes: Backlog already is that list.

## Current state
- Marks: one per item, `'none' | 'star' | 'backlog'` (`ui/lib/itemstate.js`, `items[id].mark`); Y on home toggles star,
  backlog via the item sheet. Home sort tiers star → backlog → rest (`ui/assets/nav.js` `sortTiered`).
- Opening a movie/show shows a **start sheet** (`ui/assets/playerui.js:343-407`): movie = Continue / Start from the
  beginning; show = Continue · Restart the episode · Restart the series · Pick an episode (4 cards). "Pick an episode"
  opens the episode sheet (`:320-340`) where X marks a whole season watched and LB/RB switch seasons.
- Watched state per file: `watch[contentKey].watched` (`itemstate.js:61-95`), auto-set by
  `ui/lib/media/watch.js:isWatched` (92 % or ≤ 3 min left for ≥ 20 min) in `POST /api/media/:id/progress`
  (`ui/lib/media/routes.js:123-129`). It is **sticky** (once true never auto-cleared), only visible as a ✓ inside the
  episode list; tiles show nothing.
- A "continue" category rule exists (`nav.js:20`) but depends on `resume` data from an "S3" step.
- Problems: three concepts with overlapping meaning (Backlog, watched, Continue); "Restart the series" silently
  un-watches everything; a show's tile doesn't say which episode is next; no way to mark one movie watched/unwatched
  from the grid; the start sheet appears even when there is only one sensible choice.

## Target
1. **Three visible statuses**, shown as marks on every tile (design system `.c-mark--fav/--backlog/--done`):
   **Favorite** (star, gold), **Backlog** (green square, "want to watch/play"), **Done** (violet check; movies and
   shows/episodes only). Favorite and Backlog stay mutually exclusive (one `mark` field); Done is independent.
2. **X on a tile = Mark…** a small choice sheet: Favorite · Backlog · Done/Not done · Clear. Mouse: same via the
   hint button or right side of the tile sheet. Y stays Search (or star for the Wii baseline, owner's choice Q8).
3. Backlog = the watchlist. Home rows/filters "Your TV backlog", "Not done" use it. When a backlog item becomes
   Done, the Backlog mark is removed automatically (keeps the list honest); a toast says so with Undo.
4. **Start sheet only when there is a real choice**: not started → play immediately; started → sheet with
   Continue (default, focused) and Start over. Shows: Continue SxxEyy · Episodes… · Start over (episode). "Restart
   the series" moves into the Episodes sheet as a row with a confirm that says what it does.
5. Tiles show progress: movie progress bar; show tile sub-line "Next: S2 E4 · 3 left" (data: `GET /api/media/show/:id`
   already returns `next`).
6. Continue watching row/filter = items with `0 < position < done threshold`, newest `updatedAt` first.

## Data shapes
- Done for a movie/episode = `watch[contentKey].watched === true` (keep the field name; UI calls it Done). Add
  `doneBy: 'auto' | 'user'` and `doneAt` (see `S-auto-done.md`).
- Done for a show = every episode done (derived, not stored).
- No change to `mark`.

## Steps
1. [sonnet] Tile marks + progress + show "Next" sub-line (home grid render in `ui/index.html`).
2. [sonnet] Mark… sheet on X (reuse `askChoice`) calling `/api/items/:id/mark` and `/api/media/watched`.
3. [sonnet] Start sheet logic change in `openStart` (`playerui.js:343`).
4. [sonnet] Auto-clear Backlog on Done (server, where `setWatch` flips to watched; emit change).
5. [sonnet] Continue-watching rule: fill `resume` for media items in the library list (`ui/lib/library.js`) from
   `itemState.getWatch`, so `nav.js:20` works.

## Acceptance checks
- A never-started movie plays on A without a sheet; a half-watched one opens the sheet with Continue focused.
- Marking Done from the grid shows the violet check on the tile at once; Not done removes it and keeps position.
- A backlog movie that finishes loses its Backlog mark and shows Done; Undo restores Backlog.
- Show tile shows the next episode and remaining count.
- Tests: extend `test/watchstate.test.js`, `test/server-media.test.js`.
