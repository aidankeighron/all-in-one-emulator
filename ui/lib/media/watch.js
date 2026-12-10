// Pure rules for watch progress.
// A title counts as watched at 92 % or, for videos of 20+ minutes, with 3 minutes or less left (the credits).
function isWatched(pos, dur) {
    return dur > 0 && (pos >= 0.92 * dur || (dur >= 1200 && dur - pos <= 180));
}

// Where to start: 0 for no entry, or for a watched title that was left in its end zone; else five seconds back
function resumeFrom(watch) {
    if (!watch) return 0;
    if (watch.watched && isWatched(watch.positionSec, watch.durationSec)) return 0;
    return Math.max(0, (watch.positionSec || 0) - 5);
}

module.exports = { isWatched, resumeFrom };
