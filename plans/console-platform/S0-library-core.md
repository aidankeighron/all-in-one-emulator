# S0 Library core

Status: done (built in Round 1; see the 'As built' note at the end). Round 1. Builder: [sonnet] except where a step says [opus].
Depends on: nothing. Needed by: S1, S2, S3, S6, every later system.

## Purpose

One item model for everything the menu can play or watch, with ids that stay stable when a file is renamed or moved,
a content key for dedupe and cross-device state, and per-item state (star / square / none, last played, watch
position). Games keep working exactly as they do today. Movies and episodes slot into the same model later (S2, S3).

S0 adds a layer next to the current code. It does not rewrite `roms.js`, the importer or the share server.

## Current behaviour (verified in the code, 2026-12-01)

- `ui/lib/roms.js` `scanGames(romsDir, manifest)` lists `<romsDir>/<folder>/<file>` only one level deep. A folder
  counts when its lower-cased name is in some emulator's `folders` in `emulators.json` (`wii`, `gamecube`, `switch`).
  It skips dot files and dot folders. Each game is `{ id, title, console, emulator, path }`:
  - `id` = `sha1(path).hex.slice(0, 12)` where `path` is `"<folder>/<file>"` (forward slash, original case of the
    folder name on disk).
  - `title` = `cleanTitle(basename without extension)`.
  - `console` = folder name lower-cased; `emulator` = emulator id.
  - Sorted by title.
- `ui/server.js` `GET /api/games` (around line 1484): waits for startup validation, calls `validateLibrary()` (which
  calls `scanGames`), asks `artworkFor(romsDir)` for covers, fills `gamesById`, adds `installed`, `art`
  (`/api/art/<id>`), `validation`, appends games from the other computer (`remote: true`, from `remoteIndex()`),
  then sets `favorite`, `backlog`, `status` (`'star' | 'backlog' | 'none'`) and `lastPlayed` from `config.json` and
  sorts: starred, then backlog, then the rest, then remote; inside a tier by `lastPlayed` desc, then title.
- Marks and last played live in `config.json` keyed by the game's relative path: `favorites: string[]`,
  `backlog: string[]`, `lastPlayed: { [path]: ms }` (`ui/lib/config.js` `getFavorites`, `getBacklog`,
  `setGameStatus`, `getLastPlayed`, `recordLastPlayed`). `POST /api/favorites` takes `{ path, status }` or
  `{ path, favorite }`. `startGame()` calls `config.recordLastPlayed(relPath)`.
- The UI calls the "square" mark **backlog** (green square). Keep that internal name.
- Artwork cache files are named after `game.id` (`<configDir>/artwork/<id>.png|jpg|webp`, `<id>.miss`). Changing a
  game's `id` makes every cover download again.
- Save slots key games by `` `${game.console}/${slug(game.title)}` `` (`ui/lib/saves/manager.js` line 26), not by path
  or id. Changing `console` or `title` for an existing game orphans its saves.
- The validation cache (`ui/lib/validation-cache.js`) keys by game path, size and mtime.
- `config.js` `save()` writes atomically (temp file + rename, `.bak` kept, mode 0600) and `load()` falls back to the
  last good copy. Reuse that pattern; do not change `config.js` behaviour.
- `config.libraryCacheFile` is already `<configDir>/library-cache.json` (the other computer's game list). The
  route prefix `/api/library/*` is already taken by the share feature (`handleLibrary`). Do not reuse either name.
- Tests that pin this behaviour: `test/roms.test.js`, `test/server-settings.test.js` (seeds `lastPlayed` by calling
  `config.recordLastPlayed()` directly while the server runs, then expects `/api/games` order to follow it),
  `test/config-safety.test.js` (calls `config.setGameStatus`, `getFavorites`, `getLastPlayed`),
  `test/server-library.test.js`, `test/artwork.test.js`, `test/saves.test.js`.
- Node in this container is v22.23.5. The Node version inside Electron 44 is not verified. `node:sqlite` exists in
  Node 22 but is still marked experimental, so S0 uses JSON files.
- `node_modules` is not installed in this checkout, so the planner did not run `npm test`. Run it first (HANDOFF step 0).

## Decisions made in this spec

1. **Storage is JSON** in a new folder `<configDir>/items/`, written with the same atomic pattern as `config.js`.
   Fine for a few thousand items. Revisit (SQLite) only if a library passes about 20,000 items.
2. **Item id**: for a game it is exactly today's `id` (`sha1(path).slice(0,12)`), assigned the first time the file is
   seen and then kept in `items.json` even if the file moves. Covers, `gamesById` and `/api/art/<id>` keep working.
   For media items (S2/S3) it is `sha1("<categoryId>:<path>").slice(0,12)`.
3. **Content key**: `q1:` + hex `sha256( u64le(size) || first 1 MiB || last 1 MiB )`. Cheap (reads at most 2 MiB), used
   to detect moves, find duplicates and key watch positions and cross-device state. Two files with the same bytes
   share a content key but are still two items (tests rely on three games with identical one-byte content being
   three games).
4. **Full hash**: sha256 of the whole file, computed lazily in a worker thread, paused while a game runs. Used by S2
   dedupe and S6 transfer verification. Not needed for anything in Round 1 to work.
5. **Marks and last played** move to `<configDir>/items/state.json`, keyed by item id. For one schema version the
   server also mirrors writes into the old `config.json` keys, and reads merge both (see step 6). This keeps every
   existing test passing unmodified and lets the owner roll back to an older build without losing marks.
6. **Watch position** (used from S3) is keyed by content key, as the owner asked, so renames and moves never lose it.
7. **Titles and consoles of games never change in S0** (save slots depend on them).

## Files to touch

| File | Change |
|---|---|
| `ui/lib/jsonstore.js` | new. `readJson(file)` and `writeJsonAtomic(file, value)` copied from the `config.js` pattern (temp + rename, `.bak`, 0600, last-good fallback). |
| `ui/lib/contenthash.js` | new. `quickKey(file)`, a hash cache, and a background queue for full hashes. |
| `ui/lib/hashworker.js` | new. `worker_threads` worker that streams a file into sha256 and posts progress. |
| `ui/lib/items.js` | new. Item store: builds items from `roms.scanGames`, keeps ids stable, detects moves. |
| `ui/lib/itemstate.js` | new. Marks, last played, watch positions; legacy merge with `config.json`. |
| `ui/lib/config.js` | add one export: `itemsDir = path.join(path.dirname(configFile), 'items')`. Nothing else. |
| `ui/server.js` | `GET /api/games` uses `items` + `itemstate`; `POST /api/favorites` writes through `itemstate`; `startGame` records last played through `itemstate`; new `GET /api/items/:id`. Start/stop the hash queue with the game state. |
| `test/jsonstore.test.js`, `test/contenthash.test.js`, `test/items.test.js`, `test/itemstate.test.js`, `test/server-items.test.js` | new tests. |

Do not edit `ui/lib/roms.js`, `ui/lib/library.js`, `ui/lib/artwork.js`, `ui/lib/saves/*`, `ui/index.html` in S0
(S1 changes `index.html`).

## Data shapes

All files carry `schemaVersion`. A file with a higher `schemaVersion` than the code knows is read-only for that build:
log `[ITEMS] newer file, not writing` and never overwrite it.

### `<configDir>/items/items.json`

```ts
type ItemsFile = {
  schemaVersion: 1;
  updatedAt: number;                 // ms
  items: { [id: string]: ItemRecord };
};
type ItemRecord = {
  id: string;                        // 12 hex chars, stable for the life of the record
  kind: 'game' | 'movie' | 'episode';
  categoryId: string;                // games: the console folder lower-cased ('wii' | 'gamecube' | 'switch' | ...)
  root: 'games' | 'media';           // which root `path` is relative to; 'games' = config.getRomsDir()
  path: string;                      // forward slashes, relative to root, e.g. "wii/Wii Sports.iso"
  title: string;                     // games: roms.cleanTitle(...) exactly as scanGames gives it
  size: number;
  mtimeMs: number;
  contentKey: string | null;         // "q1:<64 hex>" once computed
  sha256: string | null;             // full hash once computed
  game?: { emulator: string; console: string };
  media?: { show?: string; season?: number; episode?: number; year?: number };  // filled by S2/S3
  addedAt: number;
  lastSeenAt: number;
  missingSince: number | null;       // file not found at last scan; record kept 30 days for move detection
};
```

### `<configDir>/items/state.json`

```ts
type StateFile = {
  schemaVersion: 1;
  migratedFromConfigAt: number | null;
  items: { [id: string]: { mark: 'star' | 'backlog' | 'none'; lastPlayedAt: number } };
  watch: { [contentKey: string]: { positionSec: number; durationSec: number; watched: boolean; updatedAt: number } };
};
```

### `<configDir>/items/hashes.json`

```ts
type HashCache = {
  schemaVersion: 1;
  entries: { [key: string]: { size: number; mtimeMs: number; contentKey: string | null; sha256: string | null } };
  // key = "<root>:<path>"
};
```

### API additions (server)

`GET /api/games` keeps every field it has today and adds to each local game:
`itemId` (same value as `id`), `kind: 'game'`, `categoryId` (= `console`), `contentKey` (or null). Remote games get
`kind: 'game'` and `categoryId` (= `console`), no `itemId`. Order and all other fields are unchanged.

`GET /api/items/:id` returns `{ item: ItemRecord, state: { mark, lastPlayedAt } }` or 404. Path is under `/api/items/`
on purpose (not `/api/library/`).

## Implementation steps

1. [sonnet] **Baseline.** `npm ci` then `npm test`. Write the pass/fail count into the HANDOFF S0 line. If anything
   already fails, note it and do not try to fix unrelated failures.
2. [sonnet] **`jsonstore.js`.** `readJson(file, { fallbackToBak = true })` returns `{ value, from: 'file'|'bak'|'none' }`;
   `writeJsonAtomic(file, value)` makes the folder, writes `file.tmp-<pid>` with mode 0600, copies the current file
   to `file.bak` if it parses, renames. Test: write, corrupt the file, read gives the `.bak`; missing gives `none`.
3. [sonnet] **`contenthash.js`.**
   - `quickKey(file)`: open, read `min(size, 1 MiB)` from 0 and from `max(0, size - 1 MiB)`, hash
     `u64le(size)` + both buffers (for files under 2 MiB the ranges overlap; that is fine and deterministic). Return
     `"q1:" + hex`.
   - `createHashCache({ file })`: `get(rootKey, path, stat)` returns the cached entry only if `size` and `mtimeMs`
     match; `put(...)`; `flush()` debounced 2 s through `jsonstore`.
   - `createFullHashQueue({ cache, isBusy, concurrency = 1 })`: `enqueue({ root, path, abs })`, runs `hashworker.js`
     in a `Worker`, posts `{ done, total }` progress, stores `sha256` in the cache. Before each file and every 64 MiB
     it checks `isBusy()`; when true it pauses (the worker waits on a message) and resumes when `isBusy()` turns false
     (poll every 5 s). `pause()`/`resume()`/`pending()`/`stop()`.
4. [sonnet] **`items.js`.** `createItemStore({ dir, manifest, getRomsDir, hashCache, now = Date.now })`:
   - `refresh()`: runs `roms.scanGames(getRomsDir(), manifest)`, `stat`s each file, and for each game:
     - finds the record by `root:'games'` + `path`; if none, and the hash cache has a content key for this
       path+size+mtime, looks for a record with `missingSince != null`, same `size` and same `contentKey`: that is a
       move, so update its `path`, `categoryId`, `title`, `game` and clear `missingSince`; otherwise create a record with
       `id = game.id`. If that id is already used by a different record (a file moved away and another file now has
       the old path), keep the existing record for the old content and give the new one
       `sha1(path + ':' + addedAt).slice(0,12)`; log it.
     - updates `size`, `mtimeMs`, `lastSeenAt`, and `contentKey` from the cache when present.
   - Records not seen get `missingSince = now` (once). Records missing for more than 30 days are dropped.
   - Content keys for new or changed files are computed by a small async queue (2 at a time) using `quickKey`, and the
     store is flushed when the queue drains. `refresh()` itself never waits for hashing; items may have
     `contentKey: null` for a moment.
   - `list({ includeMissing = false })`, `get(id)`, `byPath(root, path)`, `setPath(id, root, path)` (used by S2 after a
     move it made itself), `flush()`.
   - Returned game items must have the same `id`, `title`, `console`, `emulator`, `path` as `scanGames` for the same
     file. Write a test that compares them field by field.
5. [sonnet] **`itemstate.js`.** `createItemState({ file, legacy = config, now })`:
   - `getMark(item)`: `state.items[id].mark` if present, else derived from legacy `favorites` / `backlog` by
     `item.path`.
   - `getLastPlayed(item)`: `max(state.items[id].lastPlayedAt || 0, legacy.getLastPlayed()[item.path] || 0)`.
     (This is what keeps `test/server-settings.test.js` passing: it writes `lastPlayed` straight into `config.json`.)
   - `setMark(item, mark)`: write to `state.json` and mirror with `legacy.setGameStatus(item.path, mark)` while
     `schemaVersion === 1`.
   - `recordPlayed(item, t)`: write to `state.json` and mirror with `legacy.recordLastPlayed(item.path, t)`.
   - `getWatch(contentKey)`, `setWatch(contentKey, { positionSec, durationSec, watched })` (no mirror; new data).
   - One-time import on first load when `migratedFromConfigAt` is null: needs the item list, so expose
     `importLegacy(items)` and have the server call it after the first `refresh()`. It copies marks only for items it
     can find by path, sets `migratedFromConfigAt`, and never deletes the legacy keys.
6. [sonnet] **Server wiring** (`ui/server.js`):
   - Create `hashCache`, `items`, `itemState`, and the full-hash queue near the other singletons. `isBusy` for the
     queue is `() => isGameRunning()`. Do not start full hashing automatically in S0; expose
     `POST /api/items/hash` (start) so S2 can use it and the feature can be tried by hand.
   - In `GET /api/games`: keep the existing flow. After `validateLibrary()`, call `items.refresh()` (it uses the same
     `scanned` list; pass it in to avoid a second scan: `items.refreshFrom(scanned)`). Map each local game to its
     record and add `itemId`, `kind`, `categoryId`, `contentKey`. Set `g.id = item.id` before `covers.ensure` and
     before building `gamesById`, so a moved game keeps its cached cover (the artwork cache is keyed by `id`). In
     every normal case `item.id` already equals the scan id. Replace the reads of `config.getFavorites()`,
     `getBacklog()`, `getLastPlayed()` with `itemState.getMark(item)` / `getLastPlayed(item)`. Remote games keep
     `status: 'none'`, `lastPlayed: 0` exactly as now. Keep the sort code as is.
   - `POST /api/favorites`: accept `{ itemId, status }` as well as the current `{ path, status|favorite }`. Validate as
     today (400 on bad input, 400 `not_owned` when the path is not a local game). Resolve the item and call
     `itemState.setMark`. Response body unchanged.
   - `startGame`: replace `config.recordLastPlayed(relPath)` with `itemState.recordPlayed(itemFor(relPath))`, falling
     back to `config.recordLastPlayed(relPath)` if no item is found (first launch right after adding a file).
   - New `GET /api/items/:id` (regex route like `/api/art/(\w+)`).
7. [sonnet] **Tests** (see acceptance). Run the full suite. Fix only what S0 broke.
8. [sonnet] **Commit** `S0: item model, content keys, item state (games only)`.

## Acceptance checks

- `npm test` passes, with the pre-existing failures (if any, from step 1) unchanged, and these new files:
  - `test/jsonstore.test.js`: atomic write; corrupt file falls back to `.bak`; a newer `schemaVersion` is not overwritten.
  - `test/contenthash.test.js`: `quickKey` is stable; differs when one byte in the first or last MiB changes; equal
    for identical content; works on a 0-byte and a 3 MiB file; a sparse 5 GiB file (made with `fs.truncate` in tmp,
    skip on platforms where that is slow) hashes in under 1 s. Full-hash queue: pauses while `isBusy()` is true and
    resumes after.
  - `test/items.test.js`: ids equal `roms.scanGames` ids; three files with identical bytes are three items; renaming
    a file inside `wii/` keeps the item id (after its content key is known); moving it from `wii/` to `gamecube/`
    keeps the id and changes `categoryId`; a deleted file gets `missingSince` and is dropped after 30 days (fake `now`).
  - `test/itemstate.test.js`: marks set through `itemstate` show up in `config.json` too; `lastPlayed` written only to
    `config.json` is still returned; legacy import copies marks once and never deletes `config.json` keys.
  - `test/server-items.test.js`: `/api/games` games have `itemId === id`, `kind === 'game'`, `categoryId === console`;
    `POST /api/favorites` with `{ itemId, status: 'star' }` works; `GET /api/items/<id>` returns the record; 404 for
    an unknown id.
- Existing `test/server-settings.test.js`, `test/config-safety.test.js`, `test/server-library.test.js`,
  `test/artwork.test.js` and `test/saves.test.js` pass without edits.
- By hand: start the menu with an existing library; covers do not re-download (no new `[ART]` fetch lines for games
  that had covers); stars and squares are where they were.

## Risks

- Hashing on a slow disk makes the first `/api/games` after adding many games slow: quick keys run in the background
  and `refresh()` never waits for them.
- A file replaced in place with different content keeps its id (same path). Acceptable: the path is the same game.
- Two different files with equal size and equal first/last MiB get the same content key. Unlikely for disc images and
  NSP/XCI (headers differ). The full sha256 (S2/S6) settles it; S2 must not call two files duplicates on the quick key
  alone.
- The legacy mirror doubles writes to `config.json`. Remove it in a later cleanup once the owner is happy (tracked in
  HANDOFF under S11 cleanup).

## Not in S0

Categories (S1), movies and episodes scanning (S2/S3), the mouse-only audit (S10 step 1), emulator source checks (S11).

## As built (deviations from the spec above)

- `refresh()` / `refreshFrom()` are **async**. Move detection needs the content key of a file at a *new* path, and the
  hash cache is keyed by path, so it cannot know it yet. When (and only when) a record vanished with the same `size`,
  `refreshFrom` reads the 2 MiB quick key of the new file inline. Every other content key is still computed in the
  background queue, so `refresh` never waits on hashing in the common case. `items.settle()` resolves when the
  background keys are done (used by tests).
- `refreshFrom(scanned, romsDir)` returns a `Map<path, record>`; the server uses it to set `g.id = record.id`.
- `jsonstore` also exports `readVersioned(file, version)` -> `{ value, from, newer }` for the newer-file rule.
- `itemstate.getMark` prefers `state.json` unless it says `none`, then falls back to the legacy keys (so an older build
  that stars a game is still seen).
- Full hashing pauses by polling `isBusy()` every 5 s (`pollMs`) rather than checking every 64 MiB inside the worker.
- `POST /api/items/hash` queues every local game; `fullHashes.progress()` is returned but no GET progress route yet.
- Not run by hand in this session: "covers not re-downloaded, marks kept" (needs a real library); the ids are asserted
  equal to `scanGames` ids in `test/items.test.js`, which is what keeps the covers.
