# S3 Movie player and series (with TMDB metadata)

Status: built 2026-12-10 (Round 2). Round 2 (after S4). Builder: [sonnet].
Depends on: S0 (items, watch state by content key), S1 (Movies, Series, Continue watching categories), S2 (files
arrive in `<mediaDir>/Movies` and `<mediaDir>/Series`), S4 (playback plan and fallback streams).

## Purpose

Movies and shows as tiles in the menu, a controller-first player inside the Electron window, resume where you stopped,
a visible Start over button, series with seasons and episodes, and posters and episode names from TMDB cached locally.
Movies are played at their original quality. Nothing is converted to 1080p (paused by the owner).

## Current state

No media code exists. `ui/lib/serve.js` `serveFile()` already serves a file with HTTP Range (seeking works for files
Chromium can play directly). The pause window and `hotkey.js` only act while an emulator runs (`current` in
`server.js`); a playing movie is not a "game" and must not trigger emulator pause logic.

## Decisions

1. **Player**: HTML5 `<video>` in `ui/index.html` (new overlay `#player`). The source URL comes from S4's play plan:
   direct file (`/api/media/<itemId>/file`) or the S4 fallback stream. Subtitles are `<track>` WebVTT from S4.
2. **Controls**: A play/pause; Left/Right seek 10 s; LT/RT seek 60 s; Up shows the bar; Y subtitles menu; X audio
   track menu; Start = Start over (asks once); B exits and saves. The Back + Start hold does not apply (no emulator).
3. **Resume**: position saved every 5 s, on pause, on exit and on window close, into S0 `state.json` `watch` keyed by
   content key. Watched at 92 % or when fewer than 3 minutes remain in a movie (whichever comes first; credits).
   Reopening starts at `positionSec - 5`. Start over sets position 0 and keeps `watched` as is.
4. **Series**: show -> season -> episode from S2's folder layout and name parsing. Clicking a show resumes the next
   unwatched or half-watched episode at once; the episode list is a button (Y on the show tile, or "Episodes" in the
   player). Autoplay of the next episode after a 10 s countdown that B cancels. "Mark season watched" in the list.
   One shared watch history (no profiles).
5. **Tiles**: Movies category lists movies; Series lists shows (one tile per show, badge with unwatched count);
   Continue watching lists in-progress movies and, per show, the next episode, newest first. Progress bar on tiles.
6. **TMDB metadata**:
   - Off until the owner enters their own TMDB API key (v3 key or v4 read token) in Settings -> Movies (on-screen
     keyboard, or phone keyboard after S9). Stored in `config.json` (`tmdb.key`), never in the repo, never logged.
     No app-level key is shipped: a key baked into an open-source repo is public and against the point of the content
     rule. Without a key, titles come from folder names and tiles show the title on a plain card.
   - Look-ups: `search/movie?query=&year=`, `search/tv?query=`, `tv/{id}/season/{n}`; posters at a modest size
     (`w342`) and episode stills off by default. Cache JSON and images under `<configDir>/media-meta/` and never
     refetch unless the owner asks ("Fix match" or "Refresh").
   - "Fix match" screen: search results list, pick with the controller.
   - Attribution line and logo on the Movies settings page and an About line, per TMDB terms (research item R-TMDB).
7. **Game art** stays in `ui/lib/artwork.js`, unchanged.

## Files to touch

| File | Change |
|---|---|
| `ui/lib/media/scan.js` | new. Builds movie/episode items from `<mediaDir>` for the S0 item store (`root: 'media'`, `kind: 'movie' | 'episode'`, `media: { show, season, episode, year }`). |
| `ui/lib/items.js` | accept a second source (media scan) next to `roms.scanGames`; ids `sha1("<categoryId>:<path>").slice(0,12)`. |
| `ui/lib/media/tmdb.js` | new. Client with injected `fetchImpl`, cache, rate limiting (max 20 requests/s, back off on 429), match scoring reused from `artwork.js` `titleMatch`. |
| `ui/lib/media/series.js` | new. Show/season/episode grouping, next-episode choice, unwatched counts. |
| `ui/lib/itemstate.js` | `watch` read/write helpers already exist from S0; add `markWatched(contentKeys[])`. |
| `ui/server.js` | `/api/media/*`: `GET items`, `GET show/:show`, `GET :id/play` (S4 play plan), `GET :id/file` (`serveFile`), `POST :id/progress`, `POST :id/watched`, `GET art/:id`, `POST tmdb/key`, `POST tmdb/match`. Movies/Series items also returned in `/api/games` with `kind` and `categoryId` so S1 shows them. |
| `ui/assets/nav.js` | `continue` rule and series-tile sort. |
| `ui/index.html` | player overlay, episode list sheet, Movies settings tab, tile progress bars. |
| `test/media-scan.test.js`, `test/series.test.js`, `test/tmdb.test.js`, `test/server-media.test.js`, `test/watchstate.test.js` | new. |

## Data shapes

```ts
type PlayProgress = { itemId: string; positionSec: number; durationSec: number };   // POST body
type MediaMetaCache = {                                  // <configDir>/media-meta/<tmdbType>-<tmdbId>.json
  schemaVersion: 1; fetchedAt: number; tmdbId: number; type: 'movie' | 'tv';
  title: string; year?: number; overview?: string; poster?: string;   // local file name
  seasons?: { season: number; episodes: { episode: number; name: string; runtimeMin?: number }[] }[];
};
type MediaMatch = { schemaVersion: 1; matches: { [key: string]: { tmdbId: number; type: 'movie' | 'tv'; manual: boolean } } };
// key = "movie:<folder name>" or "tv:<show folder name>"; <configDir>/media-meta/matches.json
```

## Implementation steps

1. [sonnet] `media/scan.js` + item store second source; tests with a temp `mediaDir` tree.
2. [sonnet] `series.js` + tests: ordering, specials (season 0) last, multi-episode files, next-episode rules.
3. [sonnet] Watch state API and tests: save, resume, watched threshold, start over, keyed by content key (rename a
   file, position kept).
4. [sonnet] Player overlay using S4 play plans; keyboard equivalents (Space, arrows, Esc).
5. [sonnet] Series UI and Continue watching.
6. [sonnet] `tmdb.js` with a fake `fetchImpl` in tests; Settings -> Movies (key entry, attribution, "Fetch posters now").
7. [sonnet] README section. Commit `S3: movie player, resume, series, TMDB metadata`.

## Acceptance checks

- `test/watchstate.test.js`: progress saved and read by content key; renaming the file keeps it; 92 % marks watched.
- `test/series.test.js`: `Show/Season 01/Show - S01E02.mkv` patterns group correctly; clicking a show picks the next
  half-watched, else next unwatched, else the first.
- `test/tmdb.test.js`: no key -> no network calls at all; with a key, one search per new title, cached on the second
  run; 429 backs off; the key never appears in logs (capture `console`).
- `test/server-media.test.js`: media items show up under categories `movies` and `series`; `/api/media/:id/file`
  supports Range; progress round-trips.
- By hand: close mid-movie, reopen another day, resumes within 5 s; Start over works; a season autoplays in order;
  everything with the controller only; Back + Start during a movie does nothing odd.

## Risks

- TMDB terms and attribution must be read before release (R-TMDB). The key belongs to the owner.
- Odd naming (anime absolute numbering, date-based shows): show them under "Needs a decision" in S2 instead of guessing.
- Electron autoplay policy: the window allows sound from the start (README says so); a plain browser needs a press first.

## Not in S3

Conversion to 1080p (paused), profiles, skip intro / credits detection (later idea), streaming to other devices (S8).

## As built (2026-12-10)

Files: `ui/lib/media/{scan,series,watch,tmdb,routes}.js`, `ui/assets/{playerlogic,playerui}.js`; `items.js` has a `media` root
(`refreshMedia`, `ensureContentKey`); tests `media-scan`, `items-media`, `series`, `watchstate`, `playerlogic`, `tmdb`,
`server-media`, plus new `nav` cases. `npm test` 479 pass. Deviations and corrections:

- **Y on a show tile** opens the episode list as designed; **X** still cycles the mark (X and Y both cycle it on games and movies).
- Marks for movies and shows live only in `state.json`; `config.json` is not touched. `/api/favorites` accepts media ids.
- Movies and shows appear in *Everything* after all games and never in *Recently played*; `nav.js` `groupRank` sorts games, then media, then remote games.
- "Watched" at 92 %, or under 3 minutes left only for videos of 20+ minutes (a short clip is not watched at once).
- The movie playing keeps the display awake (Electron `powerSaveBlocker`) and defers the idle action; background jobs still only look at `isGameRunning()`.
- The on-screen keyboard cap is 512 characters for the TMDB key entry (128 elsewhere); Ctrl+V pastes.
- The TMDB logo is not committed (the notice text and a themoviedb.org link are shown); add the official logo file before a public release (owner check).
- Owner-only: real TMDB key, real controller, real HDR/4K files (see Round 2 owner checks).

### Browser drive (2026-12-10, headless Chromium via Playwright, `npm run server`, fake standard pad)

Fixtures generated at run time (not committed): two VP9/Opus WebM episodes (8 s), a 20 s VP9 WebM movie with a sidecar `.en.srt`,
and a 10 s H.264 + AC-3 MKV. Playwright's Chromium here reported `h264: probably, vp9: probably, mkv: maybe`, so the remux path was
also played for real. Results: caps reported; Movies and Series tiles (series badge 2); direct play; Right/Left ±10 s, RT/LT 60 s
(clamped), subtitles menu with English cue track showing, bar show/hide; B saves (position 8 s), tile progress bar and Continue
watching; resume at 3 s; Start over (asks, then position < 2 s); end marks watched; show tile Y opens the episode sheet, A plays,
10 s countdown, B cancels, countdown starts episode 2, episode 1 watched; MKV AC-3 plays through remux, `stream-start?start=4` gives
an MP4 with H.264 320x240 + AAC, no orphan ffmpeg after the request ends; Settings, Movies shows "No key" and the four Video
checks; keyboard (`]`, Space, Esc) works, LT/RT inside the player seek. No `pageerror`.
Found and fixed: the episode sheet showed the show name twice when TMDB has no name (now "Episode N"). A fixture movie named
"Remux ..." was titled with its whole file name because `classify.js` treats "remux" as release junk (pre-existing, left).
Note: A/B pressed within about 0.6 s of the previous action are dropped by the existing `lastInputTime` gating (same for every screen).
Not tested: real controller, Electron H.264/HEVC playback, real TMDB key and Fix matches against the live service, 4K/HDR/DTS
files, GPU encoders, Windows ffmpeg download, the power-save blocker in the real app.
