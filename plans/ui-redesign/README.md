# UI redesign: research, design system, seven mockups, specs

## Goal
A controller-first console menu that stays fully usable with mouse and keyboard, with consistent typography and
spacing, a simpler Settings and Import, faster finding of ~20 games / 20 movies / 20 shows (growing), and a Wii
look that is based on measured reference rather than memory. This folder is **plan only**: nothing under `ui/` was
changed.

## What is here
| Path | What |
|---|---|
| `research/menu-design-principles.md` | Console/TV guidelines (Xbox, Android TV, tvOS, Roku, Steam Deck, Switch, Wii, Plex) distilled into 24 numbered principles with sources |
| `reference/wii-reference.md`, `reference/wii-derived.css` | Wii Menu measurements (geometry, tiles, footer, settings pages, type, colour, timing, sound IDs, pointer) with source URL, licence and confidence per fact. No Nintendo assets copied |
| `design-system/tokens.css`, `components.css`, `styleguide.html` | Tokens (type scale, 4 px spacing, radii, one border width, colours incl. Favorite/Backlog/**Done**, focus, motion, light/dark) and every component; open the styleguide in a browser |
| `mockups/index.html` + `1-…7-….html` | Seven clickable mockups, each with Home, Settings, Import (+ extra views) and a “Design rationale” panel with the controller map |
| `specs/S-*.md` | Implementation specs, each step marked [sonnet] / [opus] |
| `screenshots/` | Current app (`current-*.png`) and every mockup / styleguide at 1280×720 and 1920×1080 (`node plans/ui-redesign/screenshots/shoot.js [filter]` from repo root) |
| `HANDOFF.md` | Ordered build checklist |

## Current-state audit (file:line)
- **Mouse gaps** (owner's bug included): ImportUI folder browser can only be confirmed with X (`ui/assets/importui.js:222`,
  hint `:120`), reached from Settings → Change folder (`ui/index.html:5511-5526`). About 20 more hint lines name
  pad-only actions (save sheet `index.html:3015`, player `playerui.js:43`, episodes `:49`, downloads `downloadsui.js:59`,
  devices `devicesui.js:206`, keys `keysui.js:112`, setup `setupui.js:20`…). Full table: `specs/S-mouse-parity.md`.
  The Controllers page already has clickable hints (`index.html:2189-2223`) — the pattern to reuse.
- **Visual inconsistency**: 32 font sizes (10–24 px, incl. 11.5/12.5), 39 radii, 118 paddings, 66 margins,
  34 borders, 65 shadows; duplicate `--wii-blue-deep` (`index.html:27` vs `ui/assets/wii-menu.css:6`); hex-named
  tokens; inline styles; each module (`importui.js:5-29`, `playerui.js:5-30`, …) ships its own CSS; fonts named but not
  bundled (`index.html:40`). Settings text is 13–14 px (below 10-foot minimums).
- **Settings**: six tabs (`index.html:1146-1151`) of two-column free-form cards (`:566-577`, `:1155-1500`); spatial
  focus zig-zags between columns (`:5401`).
- **Import**: three tabs Review / Watched folders / Recent imports (`importui.js:40`); every non-certain file needs a
  decision and a Start-to-commit; scans only when opened (`ui/lib/importer/index.js`, routes `ui/server.js:2083-2104`).
- **Media flow**: start sheet with 2–4 choices on every open (`playerui.js:343-407`), episode sheet with season mark
  (`:320-340`, `:483`); watched auto-rule 92 % / ≤ 3 min (`ui/lib/media/watch.js:3-5`), sticky, invisible on tiles.
- **Library data available now** (`ui/lib/library.js`, `roms.js`, `itemstate.js`, `media/tmdb.js`): title, system,
  path, mark (none/star/backlog), lastPlayedAt; media position/duration/watched/updatedAt, TMDB year/overview/poster.
  **Not available**: genres (TMDB `genre_ids` not stored), play count, time played, added date for media (check).
- Home: 12 tiles/page (4 cols, `CHANNELS_PER_PAGE`), categories Games/Movies/Series (`ui/lib/categories.js`), LT/RT
  category, LB/RB page (`ui/assets/nav.js`).

## Research summary (details in `research/` and `reference/`)
- 10-foot: design at 960×540 epx and scale; ~5 % safe area; body text ≥ 24 px at 1080p; targets ≥ 64 px; one
  unmistakable focus (scale + 2-colour ring); every direction means one thing per screen; ≤ 6 presses across.
- Controller vocabulary shared by Switch/Xbox/PS/Steam: A select, B back, X/Y contextual (Y = search on Xbox),
  bumpers = tabs, triggers = big jumps (pages/letters), View/Menu = sort/options; hint bar bottom-right.
- Wii: 832×456 logical, 4×3 grid of 170×96 tiles, 4 pages × 12, footer from 74 % height, Settings pages = ~4 huge
  buttons per page with L/R paging; page slide ≈ 683 ms, crossfade ≈ 333 ms; Rodin font (not shippable → M PLUS 1p, OFL).
- Credits: median 4:26 (6,515 films), 5:43 for 2020s films; Plex default watched = 90 % (see `specs/S-auto-done.md`).

## Decisions and why
- **D1 Mouse parity first**, no visual change: every hint becomes a button calling the same dispatcher as the pad.
  It fixes the owner's bug and is independent of the visual direction.
- **D2 One design system** (`design-system/`) with rem tokens scaled to the viewport (`html { font-size: min(100vh/67.5,
  100vw/120) }` → 16 px at 1080p, 10.7 px at 720p): one type scale (22/26/28/36/48/72 px at 1080p), 4 px spacing,
  one border width, focus ring + scale. Replaces the 32 sizes.
- **D3 Settings = rail + rows** (7 task-based sections). Linear focus, LB/RB sections, values change in place.
- **D4 Density**: default 5×3 or denser grids instead of 4×3; titles always printed under art; density is a
  setting/toggle (Normal / Dense / Large). The Wii baseline keeps 4×3 for fidelity.
- **D5 Import = watched folders list + auto-sort**; only undecidable files ask; Recent imports tab removed, undo kept.
- **D6 Three statuses**: Favorite, Backlog, **Done** (movies/episodes), Done auto-set by a runtime-scaled window.
- **D7 Recents** stored as `lastPlayedAt` + new `playCount` / `playMs` / media `plays`, feeding a Recently played
  row/slot and Recent / Most played sorts.
- **D8 Every mockup** shares the same Settings and Import screens (they are the specs' target); the home screen is
  where the seven directions differ.

## The seven mockups
1. **Wii-faithful baseline** (`1-wii`): measured Wii Menu translated; reference for fidelity, not the recommendation.
2. **Switch-style** (`2-switch`): dark, Jump back in (8 recents) + All games 10×2 with sort chips.
3. **XMB / PS3** (`3-xmb`): chosen as the "other console" because it is the purest list-based console UI — opposite
   of the grid consoles — and has the fastest category switching.
4. **Netflix rows (A)** (`4-rows`): stacked rows; rationale lists feasible-now rows (Continue watching, Recently played,
   favorites, Next episodes, TV backlog, Rewatch, Never played, per-system) vs needing data (Most played → playCount,
   genre rows → TMDB genres).
5. **Games vs media (B)** (`5-split`): two different UIs (cool dense box-art grid + last-played card; warm poster wall
   + Continue watching), View button switches; overlap (recents/continue) discussed in its rationale.
6. **Shelf** (bespoke, `6-shelf`): case spines, all 60 titles and all 3 categories on one screen.
7. **Index** (bespoke, `7-index`): find-it-fast dense grid + filter/sort/size chips + A–Z rail + keyboard search.
Recommendation: **7-index or 2-switch structure, with the Wii-derived look** (glossy tiles, light theme, dock,
sounds) — best finding speed and density while keeping the Wii feel; 4-rows as an optional "Home" tab.

## Risks
- Settings rewrite touches many element ids read elsewhere in `index.html` (grep each before removing).
- Auto-sort import moves files without a press: must wait for stable file sizes, never trash automatically, keep journal.
- Fonts: M PLUS 1p adds ~1–2 MB per weight; subset or use 2 weights.
- `index.html` is 6,152 lines; do the redesign in small, screenshot-verified steps.
- Mockups are rough: real art (box art, posters) changes perceived density; validate with the owner's library.

## Open questions (recommended answer first)
1. Which home direction? **7-index structure with the Wii look**; alt: 2-switch.
2. Bundle M PLUS 1p (OFL) as the UI font? **Yes, 2 weights, subset to Latin + JP kana**; alt: system font stack.
3. "Watchlist flow" = the movie/show start sheet + episodes + watched marking (my reading)? **Yes**; alt: a separate
   "Watch later" list (Backlog would cover it).
4. Auto-Done rule: **window = clamp(10 % of runtime, 7–15 min) for movies, clamp(5 %, 45 s–3 min) for episodes,
   80 % floor, half-watched requirement**; alt: plain 90 % (Plex default).
5. Should Done remove Backlog automatically? **Yes, with Undo toast**; alt: keep both.
6. Import auto-moves files the classifier is sure about, without review? **Yes, setting default on**; alt: default off.
7. Drop the Recent imports history screen (keep undo as one row + toast)? **Yes**; alt: keep as a sub-page.
8. Y on a tile: **Search** (Xbox convention, X = Mark…); alt: keep Y = star (today's behaviour).
9. Default density: **Dense (6×4 / 8–10 wide posters)**; alt: Normal 5×3.
10. Background scans of watched folders every 10 min while idle? **Yes**; alt: only on app start + Scan now.
