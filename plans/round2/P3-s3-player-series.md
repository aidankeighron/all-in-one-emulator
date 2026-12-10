# P3 S3 movie player and series (steps 1-7)

Design record: [`plans/console-platform/S3-movie-player-series.md`](../console-platform/S3-movie-player-series.md)
(read Purpose, Decisions, Data shapes). This file is the build order with the README corrections applied.
Needs P2 (S4) committed. Commit at step 7: `S3: movie player, resume, series, TMDB metadata`.

Owner rules: resume keyed by **content key**; Start over; series; **controller only** (keyboard/mouse as extras);
TMDB only with the owner's own key typed in Settings, **no key in the repo, never logged**; never ship, host or link
content; movies keep original quality; background work pauses while an emulator runs.

Defaults for open questions if the owner has not answered (see [README.md](README.md)): Q2 = movies and shows appear
in Everything after all games and not in Recently played; Q3 = autoplay next episode on, with a Settings switch.

## Files

New: `ui/lib/media/scan.js`, `ui/lib/media/series.js`, `ui/lib/media/watch.js`, `ui/lib/media/tmdb.js`,
`ui/lib/media/routes.js`, `ui/assets/playerlogic.js` (pure, UMD like `nav.js`), `ui/assets/playerui.js`
(player + episode sheet + fix-match screen), tests `test/media-scan.test.js`, `test/items-media.test.js`,
`test/series.test.js`, `test/watchstate.test.js`, `test/playerlogic.test.js`, `test/tmdb.test.js`,
`test/server-media.test.js`.

Changed: `ui/lib/importer/classify.js` (export `parseEpisode`, `parseMovie`, nothing else changes), `ui/lib/items.js`,
`ui/lib/itemstate.js`, `ui/lib/config.js` (TMDB key and media prefs), `ui/assets/nav.js` (group order),
`ui/server.js`, `ui/index.html`, `electron/main.js` (power save blocker only), `README.md`, the ten server tests
listed in README risk 7 (one `process.env.MEDIA_DIR = tmp('media')` setup line each, no assertion changes).

Do not touch: `ui/lib/hotkey.js`, `daemon/`, `ui/lib/saves/*`, game titles/paths, `ui/lib/artwork.js` (only import
`titleMatch` from it), `test/items.test.js` and `test/itemstate.test.js` (must pass unmodified).

## Data shapes (additions to S3's)

```ts
// media record in <configDir>/items/items.json (same store as games)
type MediaRecord = { id: string; kind: 'movie' | 'episode'; categoryId: 'movies' | 'series'; root: 'media';
  path: string /* relative to mediaDir, '/' separators */; title: string; size: number; mtimeMs: number;
  contentKey: string | null; sha256: null; addedAt: number; lastSeenAt: number; missingSince: number | null;
  media: { show?: string /* show folder name */; season?: number; episode?: number; episodeEnd?: number; year?: number;
           folder: string /* "Movies/<folder>" or "Series/<show>" */ } };
// tiles added to GET /api/games `games` (same fields the grid already reads)
type MediaTile = { id: string; itemId: string; kind: 'movie' | 'show'; categoryId: 'movies' | 'series';
  path: string /* movie: relPath; show: 'Series/<show>' (unique, used by tile matching) */; title: string;
  installed: true; remote: false; art: string | null /* /api/media/art/<id> */; lastPlayed: 0;
  status: 'none' | 'star' | 'backlog'; favorite: boolean; backlog: boolean;
  progress?: number /* 0..1, movie in progress */; unwatched?: number /* show */;
  resume?: { updatedAt: number; itemId: string /* what A plays */ } };
type WatchView = { positionSec: number; durationSec: number; watched: boolean; updatedAt: number; resumeSec: number };
type ShowView = { show: { id; title; art }; next: string | null /* itemId */;
  seasons: { season: number; label: string /* "Season 1" | "Specials" */;
    episodes: { itemId; title; season; episode; episodeEnd?; name?: string /* TMDB */; progress: number; watched: boolean }[] }[] };
```

Show id: `sha1('show:' + showFolder).slice(0, 12)` (hex, matches the `\w+` route pattern).

## Steps

### Step 1 [sonnet] media scan + media root in the item store

1. `classify.js`: add `parseEpisode, parseMovie` to `module.exports` (no other change; `test/importer-classify.test.js`
   unchanged).
2. `media/scan.js`: `scanMedia(mediaDir) -> MediaScan[]` (`{ path, kind, categoryId, title, media }`), sync walk:
   - skip names starting with `.` (the importer's `.emumenu` staging and `.emumenu-trash`), non-video extensions
     (`classify.VIDEO_EXT`), and `sample` files under 100 MiB;
   - `Movies/<folder>/<file>` (and loose `Movies/<file>`): `parseMovie(folder or base)` -> title/year;
     `media.folder = 'Movies/<folder>'`;
   - `Series/<Show>/<Season NN|Specials|any>/<file>` and `Series/<Show>/<file>`: `parseEpisode(base, parents)`;
     season from `Season NN` folder when the name has none, `Specials` = 0; show = the `<Show>` folder name (not the
     parsed name); files with no episode number get `episode: null` and sort last (S3 risk: never guess);
   - returns `[]` when `mediaDir` does not exist.
3. `items.js`: generalise without changing game behaviour:
   - `refreshFrom(scanned, rootDir = getRomsDir(), root = 'games')`: every `rec.root === 'games'` test becomes
     `=== root`; `touch()` uses `hashCache.get(rec.root, ...)` and the record's root folder (`dirFor(root)`:
     `getRomsDir()` or `getMediaDir()`); new records for `media` get the `MediaRecord` shape and id
     `sha1(`${categoryId}:${path}`)`; moves (same size + content key) keep the id, update `path`, `title`, `media`.
   - `createItemStore({ ..., getMediaDir, scanMedia = require('./media/scan').scanMedia })`; `refresh()` refreshes
     games, then media when `getMediaDir` is given; new `refreshMedia()`.
   - `ensureContentKey(id)`: returns `rec.contentKey` or computes `quickKey` inline, stores it (and in `hashCache`),
     flushes, returns it; `null` if the file is gone.
4. `server.js`: pass `getMediaDir: () => config.getMediaDir()` to `createItemStore`; in `GET /api/games` call
   `items.refreshMedia()` after the games refresh and `videoRoutes.enqueueFor(<media records>)`; the S4 `resolve`
   uses `await items.ensureContentKey(id)`.
5. Add `process.env.MEDIA_DIR = tmp('media')` (each file's own temp helper) to the ten server tests in README risk 7.

Tests: `media-scan.test.js` (temp tree: `Movies/The Matrix (1999)/The.Matrix.1999.1080p.mkv`, loose movie,
`Series/Show/Season 01/Show - S01E02.mkv`, `Series/Show/Specials/Show - S00E01.mkv`, `.emumenu-trash/x.mkv` ignored,
small `sample.mkv` ignored, `notes.txt` ignored). `items-media.test.js` (games and media in one store: ids differ,
media id = `sha1('movies:<path>')`, rename a movie with the same bytes -> same id and content key, a missing media file is
marked missing without touching games, `ensureContentKey` returns a `q1:` key at once for a fresh record).
`test/items.test.js` must pass **unmodified**.

### Step 2 [sonnet] `media/series.js` (pure) + tests

`groupShows(records, watchOf)` -> per show `{ id, title, folder, seasons: [...] }` ordered: seasons ascending with
**season 0 (Specials) last**, episodes by `episode` (null last, then title); a multi-episode file (`episodeEnd`) is one
entry covering `E01-E02`. `nextEpisode(show, watchOf)`: the newest-updated half-watched episode (`positionSec > 0`,
not watched) if any, else the first unwatched after the last watched one in order, else the first episode.
`unwatchedCount(show, watchOf)`. `watchOf(contentKey) -> watch entry | null`.

`test/series.test.js`: `Show/Season 01/Show - S01E02.mkv` patterns group right; specials last; `S01E01-E02` one entry;
next = half-watched, else next unwatched, else first; unwatched count.

### Step 3 [sonnet] watch state, media routes, tiles in `/api/games`, marks

- `itemstate.js`: `markWatched(contentKeys, watched = true)` (keeps `positionSec`; `watched: false` also resets
  position to 0); `setMark` skips the legacy `config.json` mirror when `item.root && item.root !== 'games'`
  (games unchanged). `test/itemstate.test.js` unmodified.
- `media/watch.js` (pure): `isWatched(pos, dur) = dur > 0 && (pos >= 0.92 * dur || (dur >= 1200 && dur - pos <= 180))`;
  `resumeFrom(watch)`: `0` if no entry, or watched and in the end zone, else `max(0, positionSec - 5)`.
- `media/routes.js` `createMediaRoutes({ items, itemState, series, tmdb, getMediaDir, onPlaying, log })`,
  checked **before** the S4 video routes in the `/api/` chain (reserved first segments `items show art tmdb watched`
  must never be read as an item id):

| Route | Answer |
|---|---|
| `GET /api/media/items` | `{ movies: MediaTile[], shows: MediaTile[] }` |
| `GET /api/media/show/:showId` | `ShowView` (episode `name` from TMDB cache when present) |
| `GET /api/media/:id/watch` | `WatchView` (by `ensureContentKey`) |
| `POST /api/media/:id/progress` `{ positionSec, durationSec, playing }` | saves via `setWatch` with `watched = previous || isWatched(...)`; calls `onPlaying(playing)`; `{ watched }` |
| `POST /api/media/:id/start-over` | position 0, `watched` kept |
| `POST /api/media/watched` `{ itemIds, watched }` | `markWatched` for their content keys (season "mark watched") |
| `GET /api/media/art/:id` | cached poster for a movie id or show id (step 6), else 404 |

- `/api/games`: append `MediaTile`s (movies; one tile per show) to `games` before sorting. Movie `resume` only when
  in progress (`positionSec > 0 && !watched`), `progress = pos / dur`. Show `resume` when any episode has a watch entry
  and `nextEpisode` exists: `{ updatedAt: newest episode updatedAt, itemId: next }`. Marks from `itemState.getMark({ id })`.
  Sorting (server and `nav.js` `sortTiered`): first key `group = remote ? 2 : (kind movie/show) ? 1 : 0`, then the
  existing tier, last played, title. Update `test/nav.test.js` with new cases (existing ones unchanged).
- `POST /api/favorites`: accept media records (`root === 'media'`, kind movie) and show ids (look up in the current
  show list); for those skip the path/scan check and call `itemState.setMark({ id, root: 'media' }, status)`.
- `test/watchstate.test.js` (pure + itemstate): progress saved and read by content key; renaming the file keeps it;
  92 % marks watched; a 2-minute clip is not watched at 10 s; a 45-minute episode is watched with 3 min left; resume
  minus 5 s; start over keeps `watched`; `markWatched`.

### Step 3b [opus] keep the computer awake while a movie plays

Hand to Opus (power management is platform work). Server: `mediaPlaying()` true while the last
`progress` with `playing: true` is under 30 s old; `idle` gets `gameRunning: () => isGameRunning() || mediaPlaying()`;
`start({ ..., onMediaPlaying })` hook called on transitions (a 10 s `unref` timer ends it); background jobs keep using
`isGameRunning()` only. `electron/main.js`: `onMediaPlaying: on => powerSaveBlocker` `start('prevent-display-sleep')`
/ `stop(id)`, one blocker at most. Test in `test/server-media.test.js` with a fake hook (true after progress, false
after the timeout, injected short timeout via env or option).

### Step 4 [sonnet] player overlay (`playerlogic.js` + `playerui.js`)

`ui/assets/playerlogic.js` (UMD, tested by `test/playerlogic.test.js`): `formatTime(sec)` (`m:ss` / `h:mm:ss`),
`absoluteTime(plan, offset, currentTime)`, `clampSeek(t, dur)`, `seekTarget(now, delta, dur)`,
`triggerSeek(prev, ltv, rtv)` (press above 0.6, release below 0.3, like `Nav.triggerEdges`).

`ui/assets/playerui.js` builds overlay `#player-overlay` (z-index 70, full screen, black) with `<video>`, a bottom bar
(title, `formatTime(pos) / formatTime(dur)`, progress, `plan.reason` + `plan.warnings` info line, button hints) and small
list menus (subtitles, audio). `window.PlayerUI = { open, play(itemOrTile), episodes(showId), pad(st), key(e) }`.

- `play`: tile `kind: 'show'` -> its `resume.itemId` or `GET /api/media/show/:id` `next`. Then
  `GET /api/media/:id/play` and `GET /api/media/:id/watch`. `mode: 'unavailable'` -> close and `showToast(reason)`.
  Start at `resumeSec`: direct = set `currentTime`; restart modes = `GET stream-start?start=resumeSec`, `offset =
  startSec`, `src = stream?start=startSec&audio=..&sub=..`. Subtitles: one `<track kind="subtitles">` with
  `src = subs/<n>.vtt?shift=-offset` (`0` in direct), re-set after each restart.
- Controls (pad): **A** play/pause; **Left/Right** -10/+10 s (held repeats every 250 ms); **LT/RT** -60/+60 s
  (`triggerSeek`); **Up** shows the bar, **Down** hides it; **Y** subtitles menu; **X** audio menu (changing audio in
  direct mode re-plans with `audio=`; may switch to remux); **Start** = Start over after `askChoice('Start over?', title,
  [{ label: 'Start over', ... }])`; **B** saves and exits (in a menu: closes the menu). Restart-mode seeks are debounced
  400 ms (the bar moves at once, the stream restarts once).
- Keyboard: Space/Enter, Left/Right (10 s), Shift+Left/Right or PageUp/PageDown (60 s), Up/Down, `s` subtitles,
  `a` audio, Home = Start over, Escape = exit.
- Progress: `POST progress` every 5 s while playing (`playing: true`), on pause (`playing: false`), on exit, and on
  `pagehide` with `fetch(..., { keepalive: true })` (sends `Origin`, which `allowed()` needs).
- Errors: `video` `error` -> `POST playback-error { mode }`, reload the new plan at the current absolute time; after
  `transcode` fails show the message and stay on the bar.
- Open: `Sfx.duck(true)`; close: `Sfx.duck(false)`, `lastInputTime = Date.now() + 400`, `loadGames()` (progress bars).
- `ui/index.html`: `<script src="/assets/playerlogic.js">` and `playerui.js` after `importui.js`; in `pollGamepad()`
  add `else if (window.PlayerUI && PlayerUI.open) { ... PlayerUI.pad(st) ... }` **right after the `cf.open` branch**
  (so `askChoice` over the player gets input) with the same `lastInputTime` pattern as `ImportUI`; in `keydown` add
  `if (window.PlayerUI && PlayerUI.open) { if (PlayerUI.key(e)) e.preventDefault(); return; }` right after `cf.open`;
  add `!(window.PlayerUI && PlayerUI.open)` to `homeGridActive()` and to the `padScroll` condition. Not loaded in the
  pause window (`isPauseWindow`).
- `activate()` and the two tile `onclick`s that call `openSaveSheet(live)`: if `kind` is `movie` or `show` call
  `PlayerUI.play(game)` instead. `Back + Start` needs nothing: `hotkey.js` and `/api/game/pause-combo` act only while an
  emulator runs (`current.path`), checked.

### Step 5 [sonnet] series UI, Continue watching, tiles

- Tiles (`renderGrid` in `index.html`): media tiles use `art` or a plain title card; a thin progress bar when
  `progress` is set; show tiles get an unwatched-count badge. `installed: true` keeps them from looking uninstalled.
- On a **show** tile: **A** plays the next episode at once; **Y** opens the episode sheet (`PlayerUI.episodes(id)`);
  **X** cycles the mark (on game and movie tiles X and Y both still cycle the mark, as today). Keyboard: `e` opens
  the episode sheet. Record this deviation from S3 decision 4 ("Y on the show tile") in the S3 "As built": Y is kept,
  X takes over the mark on show tiles only.
- Episode sheet (inside `playerui.js`): seasons as headings, episodes with `S01E02 · name`, progress/watched marks;
  Up/Down move, LB/RB jump season, A plays, X on a season heading "Mark season watched" (asks with `askChoice`), B closes.
  Also reachable while an episode plays: the subtitles menu (Y) ends with an "Episodes…" entry that opens the sheet
  (playback pauses; B on the sheet goes back to the player).
- Autoplay: on `ended` for an episode with a next one and `media.autoplayNext` on, a 10 s countdown card; **B**
  cancels (stays on the end frame, then B exits), **A** plays now.
- Continue watching (`nav.js` `continue` rule, already built) now fills from `resume`; A on such a tile plays
  `resume.itemId`.
- `config.js`: `getMediaPrefs()` / `setMediaPrefs({ autoplayNext })` (default `{ autoplayNext: true }`);
  `GET /api/settings` adds `media: getMediaPrefs()`; `POST /api/settings` accepts `media`.

### Step 6 [sonnet] TMDB client, Settings -> Movies, art, fix match

Before: read `plans/console-platform/research.md` R-TMDB (else the fallback in [R1-research.md](R1-research.md), and
write "R-TMDB not done" in HANDOFF).

- `config.js`: `getTmdbKey()` (internal only), `setTmdbKey(key | '')`, stored as `config.json` `tmdb.key` (file is
  `0600`). `GET /api/settings` adds `tmdb: { hasKey }`, never the key. No key in the repo, tests or logs.
- `media/tmdb.js`: `createTmdb({ getKey, cacheDir /* <configDir>/media-meta */, fetchImpl, isBusy, now, log,
  minIntervalMs = 250 })`:
  - `enabled()`; **no key -> no network call at all** (every method returns `null`/`[]`).
  - auth: key of 32 hex -> `api_key=` query; otherwise `Authorization: Bearer <key>`. `testKey(key)` ->
    `GET /3/configuration` -> `{ ok, message }`.
  - `search(type, query, year)`, `matchFor(matchKey, { type, query, year })` (manual match in `matches.json` first,
    else best of `search` scored with `artwork.titleMatch` + year bonus; stored with `manual: false`),
    `details(type, id)` -> `MediaMetaCache` (+ `tv/{id}/season/{n}` for seasons in the library), poster `w342` to
    `<cacheDir>/posters/<type>-<id>.jpg`. Cache never refetched unless `refresh(matchKey)`.
  - one request at a time, at least `minIntervalMs` apart; 429 -> wait `Retry-After` seconds or 1, 2, 4, 8 s, max 4
    tries; waits while `isBusy()` between requests (owner rule: background work pauses during a game).
  - `redact(text)` strips `api_key=[^&\s]+` and any occurrence of the key; used on every thrown message and log line.
  - `fetchAll(items)`: for each movie folder and show without a cached match, match + details + poster; progress object.
- Routes in `media/routes.js`: `POST /api/media/tmdb/key { key }` (empty removes; non-empty is tested first and saved
  only if `ok`), `POST /api/media/tmdb/fetch` (starts `fetchAll`, 202), `GET /api/media/tmdb/status`,
  `GET /api/media/tmdb/search?type=&query=&year=`, `POST /api/media/tmdb/match { matchKey, type, tmdbId }`,
  `POST /api/media/tmdb/refresh { matchKey }`. `GET /api/media/art/:id` serves the poster for a movie/show match.
  Match keys: `movie:<Movies folder name>`, `tv:<Series show folder name>` (S3 shape).
- Settings: new tab **Movies** (`TABS` gets `'movies'` after `'library'`; a tab button and panel). Rows:
  TMDB key ("No key" / "Key saved", **Enter key** opens `askPassword('Your TMDB API key (v3 key recommended)', ..., {
  title: 'TMDB key', eyebrow: 'Movies', submit })` where `submit` POSTs the key and returns `true` or the message;
  for this entry the length cap becomes 512 and a `paste` event / Ctrl+V appends the clipboard text), **Remove key**,
  **Fetch posters now**, **Fix matches** (list of movies/shows with their match; A -> search results; Y -> new search
  text with the same keyboard unmasked), **Autoplay next episode** switch, attribution text (and logo if R-TMDB allows a
  committed copy), and an empty "Video checks" block for P4. All reachable with the D-pad (`moveFocus`/`pressFocused`).
- `test/tmdb.test.js` (fake `fetchImpl`, temp cache, capture `console.log`/`console.error`): no key -> zero fetch calls
  for search, fetchAll, art; with a key one search per new title and none on a second run (cache); 429 then 200 backs off
  (fake timers or `minIntervalMs: 0` and injected sleep); v3 key goes in the query, a long token in the header; an error
  whose URL contains the key is redacted; the key never appears in captured logs; manual match wins over auto.

### Step 7 [sonnet] README, server test, commit

- `test/server-media.test.js` (temp `HOME`, `XDG_CONFIG_HOME`, `APPDATA`, `ROMS_DIR`, `MEDIA_DIR`; files with
  **different bytes**, since equal bytes share a content key): `/api/games` has the movie under `movies` and one show
  tile under `series`; `/api/media/:id/file` answers 206 to a Range; progress round-trips; renaming the movie keeps its
  progress; star on a movie works and `config.json` favorites do not change; `GET /api/settings` has `tmdb.hasKey`
  false and no `key` field anywhere in the answer; with no key, `POST /api/media/tmdb/fetch` makes no network call
  (key posting and testing are covered in `test/tmdb.test.js` with a fake fetch, never against the real TMDB).
- `README.md`: "Movies and shows" section: media folder layout (`Movies/<Title (Year)>/`, `Series/<Show>/Season NN/`),
  import through the Import screen, player controls table, resume/Start over, series and autoplay, TMDB with your own
  key (where to get one, v3 recommended, attribution), ffmpeg needed for MKV/AC-3/DTS (P4 adds the Windows button).
- `npm test` green; update `plans/console-platform/S3-movie-player-series.md` (Status: built, "As built" with
  deviations and the README "Corrections" rows for S3); tick both HANDOFFs; commit
  `S3: movie player, resume, series, TMDB metadata`.

## Acceptance

Container: `test/watchstate.test.js`, `test/series.test.js`, `test/tmdb.test.js`, `test/server-media.test.js`,
`test/items-media.test.js`, `test/playerlogic.test.js` pass; `npm test` green; P5 drive passes.
Owner: close mid-movie, reopen another day, resumes within 5 s; Start over; a season autoplays in order; everything with
a real controller; Back + Start during a movie does nothing; the screen does not blank during a long movie; real TMDB key
fetches posters and the key is not in any log.
