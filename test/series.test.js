const test = require('node:test');
const assert = require('node:assert');
const { groupShows, nextEpisode, unwatchedCount, episodeAfter } = require('../ui/lib/media/series');

const rec = (id, show, season, episode, extra = {}) => ({ id, kind: 'episode', title: `${show} ${id}`, contentKey: `q1:${id}`, media: { show, season, episode, ...extra } });
const recs = [
    rec('s0e1', 'Show', 0, 1), rec('e3', 'Show', 1, 3), rec('e1', 'Show', 1, 1, { episodeEnd: 2 }), rec('x', 'Show', 1, null),
    rec('s2e1', 'Show', 2, 1), rec('o1', 'Other', 1, 1)
];

test('grouping: shows sorted, seasons ascending, specials last, null episodes last', () => {
    const shows = groupShows(recs);
    assert.deepStrictEqual(shows.map(s => s.title), ['Other', 'Show']);
    const show = shows[1];
    assert.deepStrictEqual(show.seasons.map(s => s.season), [1, 2, 0]);
    assert.strictEqual(show.seasons[2].label, 'Specials');
    assert.deepStrictEqual(show.seasons[0].episodes.map(e => e.itemId), ['e1', 'e3', 'x']);
    assert.strictEqual(show.seasons[0].episodes[0].episodeEnd, 2);
});

test('next episode: half-watched, else next unwatched, else first', () => {
    const w = {};
    const show = () => groupShows(recs, k => w[k] || null)[1];
    assert.strictEqual(nextEpisode(show()).itemId, 'e1');
    w['q1:e1'] = { positionSec: 0, watched: true, updatedAt: 1 };
    assert.strictEqual(nextEpisode(show()).itemId, 'e3');
    w['q1:s2e1'] = { positionSec: 30, watched: false, updatedAt: 5 };
    w['q1:e3'] = { positionSec: 10, watched: false, updatedAt: 9 };
    assert.strictEqual(nextEpisode(show()).itemId, 'e3');         // newest half-watched
    for (const k of ['e1', 'e3', 'x', 's2e1', 's0e1']) w[`q1:${k}`] = { positionSec: 0, watched: true, updatedAt: 1 };
    assert.strictEqual(nextEpisode(show()).itemId, 'e1');         // all watched: first
});

test('unwatched count and episode after', () => {
    const show = groupShows(recs, k => (k === 'q1:e1' ? { watched: true, positionSec: 0, updatedAt: 1 } : null))[1];
    assert.strictEqual(unwatchedCount(show), 4);
    assert.strictEqual(episodeAfter(show, 'e1').itemId, 'e3');
    assert.strictEqual(episodeAfter(show, 's0e1'), null);
});
