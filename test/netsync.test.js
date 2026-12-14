const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createNetSync } = require('../ui/lib/netsync');
const { createItemState } = require('../ui/lib/itemstate');
const fs = require('fs');
const os = require('os');

const recs = [
    { id: 'g1', kind: 'game', categoryId: 'wii', root: 'games', path: 'wii/A.iso', title: 'A', size: 10, contentKey: 'ck-g1', sha256: 'a'.repeat(64), game: { emulator: 'dolphin', console: 'wii' } },
    { id: 'g2', kind: 'game', categoryId: 'wii', root: 'games', path: 'wii/B.iso', title: 'B', size: 10, contentKey: 'ck-g2', sha256: null, game: { emulator: 'dolphin', console: 'wii' } },
    { id: 'm1', kind: 'movie', categoryId: 'movies', root: 'media', path: 'Movies/Heat (1995)/Heat.mkv', title: 'Heat', size: 20, contentKey: 'ck-m1', sha256: 'b'.repeat(64), media: { year: 1995 } },
    { id: 'g3', kind: 'game', categoryId: 'wii', root: 'games', path: 'wii/C.iso', title: 'C', size: 10, contentKey: 'ck-g3', sha256: 'c'.repeat(64), missingSince: 5, game: {} }
];
function setup() {
    const calls = [];
    const devices = { pathsSet: async r => calls.push(['paths', r]), serveSet: async i => calls.push(['serve', i]), statePush: async o => { calls.push(['push', o]); }, stateAll: async () => [] };
    const hashed = [];
    const items = { list: () => recs, get: id => recs.find(r => r.id === id) };
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ns-')), 'state.json');
    const holder = {};
    const itemState = createItemState({ file, legacy: null, log: () => {}, onChange: c => holder.ns && holder.ns.onLocalChange(c) });
    const ns = createNetSync({ devices, items, itemState, fullHashes: { enqueue: j => { hashed.push(j); return true; } }, getPaths: () => ({ romsDir: '/r', mediaDir: '/m' }), debounceMs: 5, log: () => {} });
    holder.ns = ns;
    return { calls, hashed, ns, itemState };
}

test('only items with a full hash are served; the others are queued for hashing; missing files are skipped', async () => {
    const s = setup();
    const r = await s.ns.syncServe();
    assert.deepEqual(r, { served: 2, hashing: 1 });
    assert.deepEqual(s.calls[0], ['paths', ['/r', '/m']]);
    const served = s.calls.find(c => c[0] === 'serve')[1];
    assert.deepEqual(served.map(i => i.itemId), ['g1', 'm1']);
    assert.equal(served[0].absPath, path.join('/r', 'wii', 'A.iso'));
    assert.equal(served[0].game.fileName, 'A.iso');
    assert.equal(served[1].media.fileName, 'Heat.mkv');
    assert.deepEqual(s.hashed.map(h => h.path), ['wii/B.iso']);
});

test('a local mark is pushed by content key; a mark applied from another device does not echo back', () => {
    const s = setup();
    s.itemState.setMark(recs[0], 'star');
    assert.deepEqual(s.calls.filter(c => c[0] === 'push'), [['push', [{ contentKey: 'ck-g1', field: 'mark', value: 'star' }]]]);
    s.calls.length = 0;
    const n = s.ns.applyOps([{ contentKey: 'ck-g1', field: 'mark', value: 'backlog' }, { contentKey: 'ck-m1', field: 'watch', value: { positionSec: 30, durationSec: 100, watched: false } },
        { contentKey: 'ck-g1', field: 'lastPlayedAt', value: 1234 }, { contentKey: 'unknown', field: 'mark', value: 'star' }]);
    assert.equal(n, 3);
    assert.equal(s.itemState.getMark(recs[0]), 'backlog');
    assert.equal(s.itemState.getLastPlayed(recs[0]), 1234);
    assert.equal(s.itemState.getWatch('ck-m1').positionSec, 30);
    assert.deepEqual(s.calls.filter(c => c[0] === 'push'), [], 'nothing echoed back');
});

test('state.apply events are applied; watch positions are pushed by content key', () => {
    const s = setup();
    s.ns.onEvent('state.apply', { ops: [{ contentKey: 'ck-g2', field: 'mark', value: 'star' }] });
    assert.equal(s.itemState.getMark(recs[1]), 'star');
    s.itemState.setWatch('ck-m1', { positionSec: 5, durationSec: 50, watched: false });
    assert.equal(s.calls.filter(c => c[0] === 'push').length, 1);
});
