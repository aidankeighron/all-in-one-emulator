const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isWatched, isDone, windowFor, resumeFrom } = require('../ui/lib/media/watch');
const { createItemState } = require('../ui/lib/itemstate');

const mk = () => createItemState({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-')), 'state.json'), log: () => {} });

test('done rule: window grows with runtime, 80 % floor, played time', () => {
    const M = 60;
    assert.strictEqual(isDone(7200 - 12 * M, 7200, 'movie', 4000), true);
    assert.strictEqual(isDone(7200 - 13 * M, 7200, 'movie', 4000), false);
    assert.strictEqual(isDone(5400 - 9 * M, 5400, 'movie', 3000), true, '90-minute film at 9 min left');
    assert.strictEqual(isDone(5400 - 10 * M, 5400, 'movie', 3000), false);
    assert.strictEqual(isDone(10800 - 15 * M, 10800, 'movie', 3000), true, '3-hour film: 15 min cap');
    assert.strictEqual(isDone(10800 - 16 * M, 10800, 'movie', 3000), false);
    assert.strictEqual(isDone(1320 - 66, 1320, 'episode', 700), true, '22-minute episode, 66 s left');
    assert.strictEqual(isDone(1320 - 70, 1320, 'episode', 700), false);
    assert.strictEqual(isDone(90, 120, 'episode', 90), false, 'a 2-minute clip: not at 75 %');
    assert.strictEqual(isDone(7200 - 300, 7200, 'movie', 30), false, 'seeking to the end does not count');
    assert.strictEqual(isDone(7200 - 300, 7200, 'movie'), true, 'unknown played time does not block');
    assert.strictEqual(isDone(5, 0, 'movie', 5), false);
    assert.strictEqual(windowFor('movie', 7200), 720);
    assert.strictEqual(isWatched(55, 59), false, 'under a minute: never');
});

test('resume is five seconds back; zero when nothing or finished', () => {
    assert.strictEqual(resumeFrom(null), 0);
    assert.strictEqual(resumeFrom({ positionSec: 100, durationSec: 5000, watched: false }), 95);
    assert.strictEqual(resumeFrom({ positionSec: 3, durationSec: 5000, watched: false }), 0);
    assert.strictEqual(resumeFrom({ positionSec: 4960, durationSec: 5000, watched: true }), 0, 'Done and within the last minute: start over');
    assert.strictEqual(resumeFrom({ positionSec: 4400, durationSec: 5000, watched: true }), 4395, 'Done with 10 min left: continue there');
});

test('progress is keyed by content key (a renamed file keeps it); markWatched and start over', () => {
    const st = mk();
    st.setWatch('q1:abc', { positionSec: 600, durationSec: 6000, watched: false });
    // a rename changes the path, not the content key
    assert.strictEqual(st.getWatch('q1:abc').positionSec, 600);
    st.markWatched(['q1:abc'], true);
    assert.strictEqual(st.getWatch('q1:abc').watched, true);
    assert.strictEqual(st.getWatch('q1:abc').positionSec, 600);
    st.setWatch('q1:abc', { positionSec: 0, durationSec: 6000, watched: true });   // start over keeps watched
    assert.strictEqual(st.getWatch('q1:abc').watched, true);
    st.markWatched(['q1:abc'], false);
    assert.strictEqual(st.getWatch('q1:abc').watched, false);
    assert.strictEqual(st.getWatch('q1:abc').positionSec, 0);
});

test('media marks do not touch config.json favourites', () => {
    const calls = [];
    const legacy = { getFavorites: () => [], getBacklog: () => [], getLastPlayed: () => ({}), setGameStatus: (...a) => calls.push(a), recordLastPlayed() {} };
    const st = createItemState({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-')), 'state.json'), legacy, log: () => {} });
    st.setMark({ id: 'm1', root: 'media', path: 'Movies/x.mkv' }, 'star');
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(st.getMark({ id: 'm1', path: 'Movies/x.mkv' }), 'star');
    st.setMark({ id: 'g1', root: 'games', path: 'wii/a.iso' }, 'star');
    assert.strictEqual(calls.length, 0);   // games are no longer mirrored either (owner OK, S11)
});

test('un-marking holds automatic Done; other device keeps this one\'s played time', () => {
    const st = mk();
    st.setWatch('k', { positionSec: 4000, durationSec: 5000, watched: false, playedSec: 3000 });
    st.markWatched(['k'], true);
    assert.strictEqual(st.getWatch('k').doneBy, 'user');
    st.markWatched(['k'], false);
    assert.strictEqual(st.getWatch('k').autoHold, true);
    st.applyWatch('k', { positionSec: 100, durationSec: 5000, watched: false });
    assert.strictEqual(st.getWatch('k').autoHold, true);
});
