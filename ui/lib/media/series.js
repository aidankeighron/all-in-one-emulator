// Pure: groups episode records into shows and seasons, picks the next episode.
// `watchOf(contentKey)` -> { positionSec, watched, updatedAt } | null
const crypto = require('crypto');

const showIdOf = folder => crypto.createHash('sha1').update(`show:${folder}`).digest('hex').slice(0, 12);

// Season 0 (Specials) last; episodes by number (null last, then title)
function groupShows(records, watchOf = () => null) {
    const shows = new Map();
    for (const r of records) {
        if (r.kind !== 'episode' || !r.media) continue;
        const name = r.media.show;
        if (!shows.has(name)) shows.set(name, { id: showIdOf(name), title: name, folder: `Series/${name}`, seasons: new Map() });
        const show = shows.get(name);
        const sn = r.media.season == null ? 1 : r.media.season;
        if (!show.seasons.has(sn)) show.seasons.set(sn, []);
        show.seasons.get(sn).push(r);
    }
    const byEp = (a, b) => {
        const ea = a.media.episode, eb = b.media.episode;
        if (ea == null && eb != null) return 1;
        if (eb == null && ea != null) return -1;
        if (ea !== eb) return ea - eb;
        return String(a.title).localeCompare(String(b.title));
    };
    return [...shows.values()].sort((a, b) => a.title.localeCompare(b.title)).map(show => ({
        id: show.id, title: show.title, folder: show.folder,
        seasons: [...show.seasons.entries()].sort(([a], [b]) => (a === 0) - (b === 0) || a - b).map(([season, eps]) => ({
            season, label: season === 0 ? 'Specials' : `Season ${season}`,
            episodes: eps.sort(byEp).map(r => ({
                itemId: r.id, contentKey: r.contentKey, title: r.title, season, episode: r.media.episode, episodeEnd: r.media.episodeEnd,
                watch: r.contentKey ? watchOf(r.contentKey) : null
            }))
        }))
    }));
}

const flat = show => show.seasons.flatMap(s => s.episodes);

// The newest half-watched episode; else the first unwatched one after the last watched; else the first episode
function nextEpisode(show) {
    const eps = flat(show);
    if (!eps.length) return null;
    const half = eps.filter(e => e.watch && e.watch.positionSec > 0 && !e.watch.watched).sort((a, b) => b.watch.updatedAt - a.watch.updatedAt);
    if (half.length) return half[0];
    let last = -1;
    eps.forEach((e, i) => { if (e.watch && e.watch.watched) last = i; });
    const after = eps.slice(last + 1).find(e => !(e.watch && e.watch.watched));
    return after || (last >= 0 ? eps[0] : eps[0]);
}

const unwatchedCount = show => flat(show).filter(e => !(e.watch && e.watch.watched)).length;

// The episode that follows `itemId` in order (autoplay), or null
function episodeAfter(show, itemId) {
    const eps = flat(show);
    const i = eps.findIndex(e => e.itemId === itemId);
    return i >= 0 && i + 1 < eps.length ? eps[i + 1] : null;
}

module.exports = { groupShows, nextEpisode, unwatchedCount, episodeAfter, showIdOf };
