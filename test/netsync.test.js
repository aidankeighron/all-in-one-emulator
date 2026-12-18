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

test('a local mark is pushed by content key; a mark applied from another device does not echo back', async () => {
    const s = setup();
    s.itemState.setMark(recs[0], 'star');
    await new Promise(r => setImmediate(r));   // the push was accepted, so the mark is no longer "unsent"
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

// ---- changes made while netd is not running, catch-up never overwriting newer local data ----
function setupOffline({ remote = [], fail = true } = {}) {
    const calls = [];
    const st = { fail, remote };
    const devices = { pathsSet: async () => {}, serveSet: async () => {}, stateAll: async () => st.remote,
        statePush: async o => { if (st.fail) throw new Error('netd is not running'); calls.push(...o); } };
    const items = { list: () => recs, get: id => recs.find(r => r.id === id) };
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ns-')), 'state.json');
    const holder = {};
    const mk = () => {
        const itemState = createItemState({ file, legacy: null, log: () => {}, onChange: c => holder.ns && holder.ns.onLocalChange(c) });
        holder.ns = createNetSync({ devices, items, itemState, fullHashes: { enqueue: () => true }, getPaths: () => ({ romsDir: '/r', mediaDir: '/m' }), debounceMs: 5, log: () => {} });
        return { itemState, ns: holder.ns };
    };
    return { st, calls, file, ...mk(), reopen: mk };
}
const tick = () => new Promise(r => setImmediate(r));

test('a change made while netd is not running is sent when netd is back (also after the menu restarted)', async () => {
    const s = setupOffline();
    s.itemState.setMark(recs[0], 'star');
    s.itemState.setWatch('ck-m1', { positionSec: 40, durationSec: 100, watched: false });
    s.itemState.recordPlayed(recs[0], 5000);
    await tick();
    assert.equal(s.calls.length, 0);
    const again = s.reopen();                 // pending changes are saved with the state
    s.st.fail = false;
    await again.ns.catchUp();
    assert.deepEqual(s.calls.map(c => `${c.contentKey}:${c.field}`).sort(), ['ck-g1:lastPlayedAt', 'ck-g1:mark', 'ck-m1:watch']);
    const n = s.calls.length;
    await again.ns.catchUp();
    assert.equal(s.calls.length, n, 'sent once; not again');
});

test('catch-up does not overwrite an unsent or newer local change, and last played never goes backwards', async () => {
    const s = setupOffline({ remote: [] });
    s.itemState.setMark(recs[0], 'star');             // unsent
    s.itemState.recordPlayed(recs[0], 9000); await tick();
    s.st.remote = [{ contentKey: 'ck-g1', field: 'mark', value: 'backlog', hlc: '1000.0000.' + 'a'.repeat(32), by: 'x' },
        { contentKey: 'ck-g1', field: 'lastPlayedAt', value: 100, hlc: '1000.0000.' + 'a'.repeat(32), by: 'x' }];
    s.st.fail = false;
    await s.ns.catchUp();
    assert.equal(s.itemState.getMark(recs[0]), 'star');
    assert.equal(s.itemState.getLastPlayed(recs[0]), 9000);
    // an older mark of mine (sent) loses against a newer one from another device, and an older watch position too
    s.itemState.setWatch('ck-m1', { positionSec: 10, durationSec: 100, watched: false }); await tick();
    const later = String(Date.now() + 100000);
    assert.equal(s.ns.applyOps([{ contentKey: 'ck-m1', field: 'watch', value: { positionSec: 77, durationSec: 100, watched: false }, hlc: `${later}.0000.${'a'.repeat(32)}` }]), 1);
    assert.equal(s.itemState.getWatch('ck-m1').positionSec, 77);
    assert.equal(s.ns.applyOps([{ contentKey: 'ck-m1', field: 'watch', value: { positionSec: 5, durationSec: 100, watched: false }, hlc: `1000.0000.${'a'.repeat(32)}` }]), 0);
    assert.equal(s.itemState.getWatch('ck-m1').positionSec, 77);
});

test('marks and positions from before state sync are sent once, but never over a value another device already has', async () => {
    const s = setupOffline({ fail: false, remote: [{ contentKey: 'ck-g2', field: 'mark', value: 'star', hlc: '5000.0000.' + 'a'.repeat(32), by: 'x' }] });
    // a state.json written by an older build: no pending list, no netSeededAt
    fs.writeFileSync(s.file, JSON.stringify({ schemaVersion: 1, migratedFromConfigAt: 1,
        items: { g1: { mark: 'star', set: true, lastPlayedAt: 700 }, g2: { mark: 'backlog', set: true } },
        watch: { 'ck-m1': { positionSec: 12, durationSec: 90, watched: false, updatedAt: 800 } } }));
    const o = s.reopen();
    await o.ns.catchUp();
    assert.deepEqual(s.calls.map(c => `${c.contentKey}:${c.field}`).sort(), ['ck-g1:lastPlayedAt', 'ck-g1:mark', 'ck-m1:watch']);
    assert.equal(o.itemState.getMark(recs[1]), 'star', 'the other device already had a value for g2');
    s.calls.length = 0;
    await o.ns.catchUp();
    assert.equal(s.calls.length, 0, 'only the first time');
});

test('a failed push leaves the change pending; a change made again meanwhile is not marked as sent by the older push', async () => {
    const s = setupOffline();
    s.itemState.setMark(recs[0], 'star'); await tick();
    s.itemState.setMark(recs[0], 'backlog'); await tick();
    s.st.fail = false;
    await s.ns.catchUp();
    assert.deepEqual(s.calls.map(c => c.value), ['backlog'], 'the latest value is what is sent');
});
