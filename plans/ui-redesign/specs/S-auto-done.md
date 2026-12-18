# S-auto-done: mark a movie Done just before the credits

Owner request: mark a movie **Done** automatically once the user has watched far enough, without waiting for the
credits to start, so that it works for essentially every movie. Done is the third status next to Favorite and Backlog
(violet check, `--c-done`, `.c-mark--done` in the design system; shown in mockups 2, 4, 5, 6, 7 wherever media appear).

## 1. What exists today (important: there already is an auto rule)
- Rule: `ui/lib/media/watch.js:3-5`
  `isWatched(pos, dur) = dur > 0 && (pos >= 0.92*dur || (dur >= 1200 && dur - pos <= 180))`
  → 92 %, or for anything ≥ 20 min, ≤ 3 min left. Same rule for movies and episodes.
- Applied in `POST /api/media/:id/progress` (`ui/lib/media/routes.js:123-129`); the player posts every 5 s while
  playing and on pause/exit (`ui/assets/playerui.js:96-101`). `watched` is **sticky**: `!!(w && w.watched) || isWatched()`.
- Stored per content (survives renames): `state.json → watch[contentKey] = { positionSec, durationSec, watched,
  updatedAt }` (`ui/lib/itemstate.js:61-66`); manual: `markWatched(keys, bool)` (`:89-96`) via
  `POST /api/media/watched` (episode sheet "mark season watched", restart series).
- `resumeFrom()` (`watch.js:8-12`) returns 0 for a watched title left in its end zone, else position − 5 s.
- Tests: `test/watchstate.test.js` (threshold, resume, markWatched).
- UI: the ✓ only appears in the episode list (`playerui.js:338`); tiles don't show it.

What's wrong with it for the owner's goal: for movies the effective trigger is 92 % (e.g. 9.6 min left of 2 h) or
3 min left, so a 100-minute film with 9-minute credits is **not** Done if the viewer stops when credits roll (92 % =
8 min left), and long animated / Marvel films (10–13 min credits) usually miss. For TV episodes, 92 % of 22 min
(1:46 left) is about right but ≤ 3 min-left on a 45-min drama is late for 1-minute credits plus "next time".

## 2. Research: how long are credits?
- Stephen Follows timed end credits on 6,515 films: **median 4 min 26 s**; films of the 2020s median **5 min 43 s**;
  about half of all films fall between 3 and 6 minutes; credits have grown steadily (bigger VFX crews), and big
  studio / VFX-heavy and animated films sit in the long tail (≈ 8–13 min; post-credit scenes add more).
  (stephenfollows.com, "Are movie end credits getting longer?")
- Plex: default "watched" threshold **90 %**, configurable 70–95 %, and optionally "at first credits marker",
  whichever is earlier (Plex support, Credits detection).
- TV episodes: end credits are typically 30–90 s (often squeezed), sometimes with a post-credit tag.
- Conclusion: a fixed 3-minute or 92 % rule misses a large share of movies; a **time window that grows with runtime
  and has a floor of several minutes** catches the long tail without marking films that still have story left.

## 3. Proposed rule
```
window(kind, dur) =
  movie   (dur >= 40 min): clamp(0.10 * dur, 7 min, 15 min)
  episode, or anything < 40 min: clamp(0.05 * dur, 45 s, 3 min)

isDone(pos, dur, kind, playedSec) =
  dur >= 60 s
  && pos >= 0.80 * dur                    // floor: never earlier than 80 % (protects short clips)
  && dur - pos <= window(kind, dur)
  && (playedSec === undefined || playedSec >= min(0.5 * dur, 20 min))   // seeking to the end doesn't count
```
| Runtime | Window | Done at | Credits covered |
|---|---|---|---|
| 22-min episode | 66 s | 95 % | typical sitcom credits |
| 45-min episode | 2:15 | 95 % | credits + "next time" |
| 85-min animated film | 8:30 | 90 % | ≤ 8.5 min credits |
| 100-min film | 10:00 | 90 % | ≤ 10 min |
| 2 h blockbuster | 12:00 | 90 % | ≤ 12 min |
| 3 h epic | 15:00 | 91.7 % | ≤ 15 min |

Why: 90 % matches the Plex default users know, the 7-min floor covers the 2020s median (5:43) with margin for short
films whose 10 % would be too small, and the 15-min cap stops a 3-hour film from being marked 18 min early. The
residual risk (a 90-min film with ≥ 3 minutes of story inside the last 9 minutes) costs little: Done never moves the
position (below) and can be undone in one press.

**Optional later [opus]:** if the file has a chapter named like "Credits" / "End credits" (ffprobe chapters,
`ui/lib/media/`), use `min(chapterStart, dur − window)` as the start of the zone (Plex's "earliest of both").

## 4. Behaviour and edge cases
- **Done never changes where you resume.** Change `resumeFrom`: if Done and `dur − pos ≤ 60 s` → 0 (start over),
  otherwise resume at pos − 5 s. The start sheet shows "Continue from 1:51:10 · Done" so the end of the film is
  still one press away.
- **Short films / clips** (< 40 min): episode window; the 80 % floor keeps a 2-min clip from being done at 62 %.
- **Long epics**: 15-min cap.
- **Scrubbing to the end**: `playedSec` (seconds actually played in the current pass; +5 s per progress post while
  playing, capped at 2× the post interval per post) must be ≥ half the runtime (max 20 min). Seeking to the end of
  an unwatched film does not mark it; the user can mark it by hand.
- **Resume across sessions / devices**: `playedSec` is stored with the watch entry and merged with max on sync.
- **TV**: per episode. A show is Done when all its episodes are (derived). Auto-Done on an episode happens before the
  up-next countdown (`playerui.js:~195-205`) starts, so "next episode" logic already sees it.
- **Manual override**: Mark… → Done sets `doneBy: 'user'`; Not done clears Done, keeps the position, and sets
  `autoHold: true`: no auto-Done until the position drops below 50 % (a new pass), so finishing the credits after
  un-marking doesn't re-mark it instantly.
- **Rewatch**: Start over keeps Done (it records "I have seen it"), resets `playedSec` to 0 and starts a new pass; on
  reaching the zone again `plays++` and `doneAt` updates. Rewatch row = Done + Favorite (S-recents).
- **Restart the series** keeps today's behaviour (un-done everything) but asks first (it already does, `playerui.js:419`).
- **Backlog**: becoming Done removes a Backlog mark (S-watchlist-flow #3), with Undo in the toast.
- **Setting**: Settings → Movies & TV → "Mark as Done automatically" (default on). Off → only manual.
- **Unknown duration** (`dur = 0`, some streams): never auto-Done.

## 5. Data shape (state.json `watch[contentKey]`, additive)
```jsonc
{ "positionSec": 6620, "durationSec": 7200, "watched": true,   // keep the name; UI label = Done
  "updatedAt": 1765800000000,
  "doneAt": 1765800000000, "doneBy": "auto",                  // 'auto' | 'user'
  "playedSec": 6400, "autoHold": false, "plays": 1 }            // plays: see S-recents
```
`setWatch` / `markWatched` must carry the new fields through and emit them via `changed()`.

## 6. Steps
1. [sonnet] `ui/lib/media/watch.js`: `windowFor(kind, dur)`, `isDone(pos, dur, kind, playedSec)`; keep `isWatched`
   as a wrapper for old callers until removed; new `resumeFrom` rule.
2. [sonnet] `ui/lib/media/routes.js` progress handler: kind from the item record (episode if it has show/season info,
   else movie); accumulate `playedSec` (only when `b.playing`); respect `autoHold` and the setting; write `doneAt`,
   `doneBy`. `start-over` resets `playedSec`, keeps `watched`.
3. [sonnet] `ui/lib/itemstate.js`: store/merge the new fields; `markWatched(keys, bool, by='user')` sets `doneBy`,
   `autoHold` on un-done.
4. [sonnet] UI: Done mark on tiles and in the start sheet; Settings toggle.
5. [opus] Review sync merge semantics of `watched`/`autoHold` between devices (conflicting manual changes).

## 7. Acceptance tests (extend `test/watchstate.test.js`, `test/server-media.test.js`)
- `isDone(7200−12*60, 7200, 'movie', 4000)` true; `isDone(7200−13*60, …)` false.
- 90-min movie: done at 81:00 (9 min left), not at 80:00.
- 3-h movie: done with 15 min left, not 16.
- 22-min episode: done with 66 s left, not 70 s; 2-min clip: not done at 75 % even within the window.
- Seek an unwatched 2-h movie to 1:55:00 and play 30 s → not Done; play the whole film → Done.
- Un-done at 95 %, keep watching to the end → stays not Done; Start over, watch again to 90 % → Done, `plays` 2.
- Done movie stopped with 10 min left → start sheet offers Continue at that point.
- `dur = 0` → never Done. Setting off → never auto-Done; manual still works.
