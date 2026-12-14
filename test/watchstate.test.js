const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isWatched, resumeFrom } = require('../ui/lib/media/watch');
const { createItemState } = require('../ui/lib/itemstate');

const mk = () => createItemState({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-')), 'state.json'), log: () => {} });

test('watched threshold', () => {
    assert.strictEqual(isWatched(92, 100), true);
    assert.strictEqual(isWatched(91, 100), false);
    assert.strictEqual(isWatched(10, 120), false, 'a 2-minute clip is not watched at 10 s');
    assert.strictEqual(isWatched(1630, 1800), true, '30-minute episode with under 3 minutes left (90.6 %)');
    assert.strictEqual(isWatched(1600, 1800), false);
    assert.strictEqual(isWatched(500, 900), false, 'under 20 minutes the 3-minute rule does not apply');
    assert.strictEqual(isWatched(5, 0), false);
});

test('resume is five seconds back; zero when nothing or finished', () => {
    assert.strictEqual(resumeFrom(null), 0);
    assert.strictEqual(resumeFrom({ positionSec: 100, durationSec: 5000, watched: false }), 95);
    assert.strictEqual(resumeFrom({ positionSec: 3, durationSec: 5000, watched: false }), 0);
    assert.strictEqual(resumeFrom({ positionSec: 4900, durationSec: 5000, watched: true }), 0);
    assert.strictEqual(resumeFrom({ positionSec: 100, durationSec: 5000, watched: true }), 95);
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
