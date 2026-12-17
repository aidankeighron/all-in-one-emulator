// Pure rules for watch progress.
// A title is Done a little before the credits: the window before the end grows with the runtime (movies 10 %, between
// 7 and 15 minutes; episodes and short videos 5 %, between 45 s and 3 min), never before 80 %, and only when about half
// of it was really played (so seeking to the end does not count).
const MIN = 60;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function windowFor(kind, dur) {
    return kind === 'movie' && dur >= 40 * MIN ? clamp(0.10 * dur, 7 * MIN, 15 * MIN) : clamp(0.05 * dur, 45, 3 * MIN);
}

function isDone(pos, dur, kind, playedSec) {
    if (!(dur >= MIN)) return false;
    if (pos < 0.80 * dur || dur - pos > windowFor(kind, dur)) return false;
    return playedSec === undefined || playedSec >= Math.min(0.5 * dur, 20 * MIN);
}

// Old callers: a movie, nothing known about how much was played
const isWatched = (pos, dur) => isDone(pos, dur, 'movie');

// Where to start: 0 for no entry, or for a Done title left within its last minute; else five seconds back
function resumeFrom(watch) {
    if (!watch) return 0;
    if (watch.watched && (watch.durationSec || 0) - (watch.positionSec || 0) <= MIN) return 0;
    return Math.max(0, (watch.positionSec || 0) - 5);
}

module.exports = { isWatched, isDone, windowFor, resumeFrom };
