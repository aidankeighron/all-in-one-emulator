# P5: Auto-mark movies and episodes Done

Full spec (rule, research, data shape, tests): `plans/ui-redesign/specs/S-auto-done.md`. Build it as written, with
the deltas below. Independent of P1-P4: can be done at any point.

## Deltas to S-auto-done.md
- Keep the stored field name `watched` (the UI says "watched"/green; no new "Done" label or violet colour: the v2
  mockups use green = watched).
- Setting: `config.media.autoDone` (default true) via `getMediaPrefs`/`setMediaPrefs` (`ui/lib/config.js:120-127`)
  and `/api/settings` `media`; Settings row in Movies & shows (`P2-settings-rows.md`). Off -> only manual marking.
- Out of scope here (they belong to `S-watchlist-flow.md`): "Done removes Backlog", the Mark… sheet,
  `plays` counter. The start sheet text "Continue from 1:51:10" is in scope only if `resumeFrom` changes (step 1).
- The tile colour (P4) needs nothing new: movie `watched`, show `unwatched === 0`.

## Steps (from S-auto-done.md §6)
1. [sonnet] `ui/lib/media/watch.js`: `windowFor(kind, dur)`, `isDone(pos, dur, kind, playedSec)`; `isWatched`
   kept as a wrapper; new `resumeFrom` rule (Done and ≤ 60 s left -> 0, else pos − 5 s).
2. [sonnet] `ui/lib/media/routes.js:123-130` progress handler: kind from the record (`episode` vs `movie`),
   accumulate `playedSec` only when `b.playing` (cap per post at 2× the player's 5 s post interval), respect
   `autoHold` and the setting; write `doneAt`, `doneBy`. `start-over` resets `playedSec`, keeps `watched`.
3. [sonnet] `ui/lib/itemstate.js`: carry `doneAt`, `doneBy`, `playedSec`, `autoHold` through `setWatch` /
   `markWatched(keys, bool, by='user')` (un-done sets `autoHold: true`); additive in `state.json`, emitted via
   `changed()`.
4. [sonnet] Setting + Settings row.
5. [opus] Sync merge review (`ui/lib/netsync.js` or wherever `watch` entries merge between devices): `playedSec`
   max-merge, conflicting manual `watched`/`autoHold`.

## Acceptance
All tests listed in `S-auto-done.md` §7, in `test/watchstate.test.js` and `test/server-media.test.js`;
`npm test` green. Manual: play a short test video to its last 5 % with the player -> tile turns green after closing
the player; setting off -> stays orange.
