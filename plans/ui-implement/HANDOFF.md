# HANDOFF: v2 UI in the real app (final)

Branch `claude/funny-rubin-trmw2t`. Not merged, no PR. Plans: `README.md` (decisions, owner answers), `P1`-`P5` specs.

## What was built
- **P1** Games/Media bubble home (LT/RT, `[`/`]`, click), 6x4+ grid, no hint bar, clock margin.
- **P2** New Settings (8 tiles, short pages, sub-pages, LB/RB sections, clickable hint chips, Yes/No power dialog).
  Old settings overlay stays in the DOM, hidden, and is used only for the Mappings editor.
- **P3** Import = "+ Watch another folder…" plus watched-folders list (Stop watching asks). No Review/Recent tabs.
  Folders are scanned once on app load (4 s after) and when Import opens; sure files auto-sort (Settings › Games toggle);
  unsure ones go to "Needs you" (place / Skip / Trash with confirm).
- **P4** Media page: `media.layout` `rows` (default; Continue-watching row first, TMDB posters, title card if none) or
  `shelf`. Gold = starred, green = watched, orange = not watched, backlog = orange + small green square.
  Switch in Settings › Movies & shows › Media page layout (live). Empty Media page has an Import… button.
- **P5** Auto-Done (`ui/lib/media/watch.js`): window before the end (movies 10 %, 7–15 min; episodes 5 %, 45 s–3 min),
  never before 80 %, needs about half actually played (forward steps ≤10 s while playing). Un-marking holds auto until
  position < 50 %. Setting `media.autoDone` (default on), row in Movies & shows.

## App map
- `ui/index.html` (one big inline script): `homeMode`, `gamePages()` (media → `mediaBuilt()`), `renderPage`,
  `renderGames`, `renderMedia`, `moveWithinMenu` / `mediaMove`, `renderFocus`, `openSettings` routing.
- `ui/assets/`: `nav.js`, `mediahome.js` (pure rows/shelf build + moves), `settingsui.js`, `importui.js`, `redesign.css`.
- Server: `ui/server.js` (`/api/settings` incl. `import`, `/api/import/scan {auto}`, `/api/import/review/commit {ids}`),
  `ui/lib/config.js` (`getMediaPrefs`, `getImportPrefs`), `ui/lib/importer/index.js`, `ui/lib/media/routes.js` (tiles,
  progress handler), `ui/lib/itemstate.js` (`setWatch` extras `playedSec/doneAt/doneBy/autoHold`; `applyWatch` keeps local extras).

## Run and test
- `node --test test/nav.test.js test/settingsui.test.js test/mediahome.test.js test/server-media.test.js test/watchstate.test.js test/server-import.test.js test/importer-*.test.js`; `npm test` for all.
- Playwright harness: `plans/ui-implement/verify/start.sh` (throw-away data, port 3123) then
  `NODE_PATH=$PWD/node_modules:$(npm root -g) node plans/ui-implement/verify/<home|settings|settings-drive|import|media|media-dark|media-settings>.js`.

## Known issues / unverified
- Never run on real hardware: pad (controller) paths for Import "Needs you", Settings › Change folder, Media rows/shelf
  are driven by the same move functions but only keyboard/mouse were exercised. Real TMDB posters not seen (stubbed art).
- Dark theme of Settings and Import not verified; Media dark checked once.
- Dead old-settings markup/functions remain (needed for Mappings only); remove in a later cleanup.
- Sync (`netsync`) only sends position/duration/watched; `playedSec`/`autoHold` stay per device (not reviewed by Opus).
- Nav memory is written 500 ms after a change (no flush on page close).
- No Done-removes-Backlog, Mark… sheet or `plays` counter (belong to `S-watchlist-flow.md`).

## Open decisions
- Media layout default is Continue-watching rows; confirm after trying both.
