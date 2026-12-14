// Pure helpers for the movie player. No DOM. Loaded by index.html (window.PlayerLogic) and by node:test.
(function (root) {
    // 83 -> "1:23", 3725 -> "1:02:05"
    function formatTime(sec) {
        const s = Math.max(0, Math.floor(Number(sec) || 0));
        const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, r = s % 60;
        const p = n => String(n).padStart(2, '0');
        return h ? `${h}:${p(m)}:${p(r)}` : `${m}:${p(r)}`;
    }
    // Restart modes play a stream that begins at `offset`; direct play has no offset
    function absoluteTime(plan, offset, currentTime) {
        return (plan && plan.seekable === 'restart' ? (offset || 0) : 0) + (currentTime || 0);
    }
    function clampSeek(t, dur) {
        const max = dur > 0 ? Math.max(0, dur - 1) : Infinity;
        return Math.min(Math.max(0, t), max);
    }
    function seekTarget(now, delta, dur) { return clampSeek(now + delta, dur); }
    // A trigger counts as pressed at half way and released below a quarter (the same as the home grid's LT / RT).
    // Returns the new state and a one-shot step (-1, 0, 1).
    function triggerSeek(prev, ltv, rtv) {
        const next = {
            lt: ltv >= 0.5 ? true : ltv < 0.25 ? false : !!(prev && prev.lt),
            rt: rtv >= 0.5 ? true : rtv < 0.25 ? false : !!(prev && prev.rt)
        };
        const rtPress = next.rt && !(prev && prev.rt), ltPress = next.lt && !(prev && prev.lt);
        return { state: next, step: rtPress ? 1 : ltPress ? -1 : 0 };
    }
    // 0..1 for a progress bar
    function fraction(pos, dur) { return dur > 0 ? Math.min(1, Math.max(0, pos / dur)) : 0; }

    const api = { formatTime, absoluteTime, clampSeek, seekTarget, triggerSeek, fraction };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.PlayerLogic = api;
})(typeof window !== 'undefined' ? window : globalThis);
