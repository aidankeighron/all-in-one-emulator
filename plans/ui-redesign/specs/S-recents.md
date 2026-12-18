# S-recents: a "recently played" system for games, movies and TV

Feeds: the Recently played row / slot (all mockups), "Jump back in" (2-switch), recents-first lists (3-xmb, 6-shelf),
sort chips Recent / Most played (2-switch, 5-split, 7-index), Continue watching (4-rows, 5-split), Rewatch (4-rows).

## Current state
- Games: `itemState.recordPlayed(item)` at launch (`ui/server.js:900`) sets `items[id].lastPlayedAt`
  (`ui/lib/itemstate.js:54-58`); legacy `config.json` `lastPlayed[path]` is still read as a fallback
  (`itemstate.js:41-45`, `ui/lib/config.js:175-238`). No play count, no time played, no session end.
- Media: `watch[contentKey] = { positionSec, durationSec, watched, updatedAt }` (`itemstate.js:61-66`), written every
  5 s while playing (`ui/assets/playerui.js:99-101`). No play count; `updatedAt` is the only "last watched" time.
- Category rules `recent` / `continue` exist (`ui/assets/nav.js:19-20`); home sort is star → backlog → rest, then
  lastPlayed desc (`sortTiered`).
- State is synced between devices via the `changed()` hook (field-level events) — new fields must go through it.

## Data shape (state.json, schemaVersion 1 → 2, additive; old readers ignore new fields)
```jsonc
{
  "schemaVersion": 2,
  "items": {
    "<itemId>": {
      "mark": "none|star|backlog", "set": true,
      "lastPlayedAt": 1765800000000,      // existing: start of the last session (ms)
      "playCount": 24,                    // new: sessions that lasted >= 60 s (games) / reached >= 5 % (media)
      "playMs": 57600000,                 // new: total time in sessions (games only; media uses positions)
      "lastSessionMs": 3600000            // new: length of the last session (games only)
    }
  },
  "watch": { "<contentKey>": { "positionSec": 0, "durationSec": 0, "watched": false, "updatedAt": 0,
                                "doneAt": 0, "doneBy": "auto|user", "plays": 2 } }   // see S-auto-done
}
```
Migration: none needed; missing numbers read as 0. Do **not** backfill playCount from guesses.

## Recording rules
- Game launch (`server.js:900`): `recordPlayed(item)` as today (keeps "Played 2 days ago" correct even after crashes).
- Game exit (`afterGame` callback in `launchGame`, `server.js:~850-897`): `recordSession(item, startedAt, endedAt)`:
  if the session lasted ≥ 60 s → `playCount++`, `playMs += dur`, `lastSessionMs = dur`. Quick crashes (the existing
  "closed right after starting" path) don't count. Paused time (pause menu) is subtracted when known.
- Media: on the first progress post of a playback that passes 5 % of the duration → `watch.plays++` and
  `items[mediaItemId].lastPlayedAt = now` (so movies and shows share one "recently played" clock with games).
  For episodes also set the **show** item's `lastPlayedAt` (the row shows the show, not the file).
- All writes through `changed()` for sync. Merge rule across devices: `lastPlayedAt` max, `playCount`/`playMs` max
  (not sum: each device holds the full number after sync).

## Derived lists (pure functions in `ui/lib/recents.js`, unit-tested)
- `recentlyPlayed(items, {kind?, limit})`: `lastPlayedAt > 0`, desc.
- `continueWatching(items, watch)`: media with `0 < position` and not done, `updatedAt` desc; shows → next episode.
- `rewatch(items)`: done media with `plays ≥ 1` and favorite, or done > 180 days ago and favorite.
- `mostPlayed(items)`: `playCount` desc, then `playMs`.
- `neverPlayed(items)`: `lastPlayedAt === 0`.
Sort options in UI: **Recent** (default), **A–Z**, **Most played**, **Added** (needs `addedAt`, already on library
items from the scanner; verify in `ui/lib/library.js` before relying on it).

## Steps
1. [sonnet] `itemstate.js`: `recordSession`, media `plays`, schemaVersion 2 write; tests in `test/itemstate.test.js`.
2. [sonnet] `server.js`: call `recordSession` from `afterGame` with start/end timestamps (keep pause time).
3. [sonnet] `ui/lib/media/routes.js` progress handler: count a play once per playback (pass a `playbackId` from the
   player, generated on each start, so seeks/resumes don't double count).
4. [sonnet] `ui/lib/recents.js` + expose `playCount`, `playMs`, `lastPlayedAt` in the library list API.
5. [sonnet] UI: Recently played row/slot + sort chip per the chosen mockup.

## Acceptance checks
- Play a game for 2 minutes → `playCount` 1, `playMs` ≈ 120000; a 5-second crash adds nothing.
- Watch 10 % of a movie twice in two sessions → `plays` 2; seeking back and forth in one session → still +1.
- Episode watched → show appears first in Recently played.
- Sync: two devices with different counts converge to the max.
- `node --test test/itemstate.test.js test/recents.test.js` green.
