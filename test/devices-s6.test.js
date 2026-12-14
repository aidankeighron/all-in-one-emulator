// ui/lib/devices.js S6 calls (P2 step 2) against a fake supervisor: each facade method sends the netd control method
// and params the Rust side expects (crates/emu-netd/src/mesh.rs, blob.rs).
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { createDevices } = require('../ui/lib/devices');

function fakeSupervisor() {
    const em = new EventEmitter();
    const sv = {
        calls: [],
        status: () => ({ state: 'running', running: true }), hasIdentity: () => true, async ensure() {},
        async call(m, p) { sv.calls.push([m, p]); return { ok: true }; },
        on: (e, f) => em.on(e, f), emit: (...a) => em.emit(...a), stop: async () => {}
    };
    return sv;
}

test('S6 facade calls map to netd control methods', async () => {
    const sv = fakeSupervisor();
    const d = createDevices({ supervisor: sv });
    const item = { itemId: 'i1', contentKey: 'ck', sha256: 'a'.repeat(64), size: 1, absPath: '/x/y.sfc', kind: 'game', categoryId: 'snes', title: 'Y' };
    await d.pathsSet(['/roms', '/media']);
    await d.serveSet([item]);
    await d.served();
    await d.settings();
    await d.setSettings({ relays: 'default' });
    await d.gameRunning(1);
    await d.peers();
    await d.catalog();
    await d.statePush([{ contentKey: 'ck', field: 'mark', value: 'star' }]);
    await d.stateAll();
    await d.transferStart({ jobId: 'j', sha256: 'a'.repeat(64), size: 1, partPath: '/roms/snes/y.sfc.part' });
    await d.transferCancel('j');
    await d.transfers();
    await d.transferForget('j');
    assert.deepStrictEqual(sv.calls, [
        ['paths.set', { roots: ['/roms', '/media'] }],
        ['serve.set', { items: [item] }],
        ['serve.list', {}],
        ['settings.get', {}],
        ['settings.set', { relays: 'default' }],
        ['game.running', { on: true }],
        ['peers.list', {}],
        ['catalog.list', {}],
        ['state.push', { ops: [{ contentKey: 'ck', field: 'mark', value: 'star' }] }],
        ['state.all', {}],
        ['transfer.start', { jobId: 'j', sha256: 'a'.repeat(64), size: 1, partPath: '/roms/snes/y.sfc.part' }],
        ['transfer.cancel', { jobId: 'j', discard: false }],
        ['transfer.list', {}],
        ['transfer.forget', { jobId: 'j' }]
    ]);
});

test('S6 events (peers, catalog, state, transfers) reach the long-poll ring', async () => {
    const sv = fakeSupervisor();
    const d = createDevices({ supervisor: sv });
    for (const ev of ['peers.changed', 'catalog.changed', 'state.apply', 'transfer.progress', 'transfer.done', 'transfer.failed', 'transfer.paused']) sv.emit('event', ev, { x: 1 });
    const got = await d.events(0, 10);
    assert.deepStrictEqual(got.events.map(e => e.event), ['peers.changed', 'catalog.changed', 'state.apply', 'transfer.progress', 'transfer.done', 'transfer.failed', 'transfer.paused']);
});
