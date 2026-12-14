// S6 state sync with real emu-netd x3 in test LAN mode (P2 step 3): a mark set on A appears on B (state.apply, no
// echo to A); concurrent changes resolve by HLC the same way everywhere; a device whose clock is 10 minutes fast
// (EMU_NETD_TEST_CLOCK_OFFSET_MS, test mode only) does not win forever because the others' clocks observe its HLC.
const test = require('node:test');
const assert = require('node:assert');
const { netdOrSkip } = require('./netd-bin');
const { makeMesh, waitFor, waitEvent } = require('./netd-mesh');

const winner = async (d, ck, field) => (await d.call('state.all')).find(o => o.contentKey === ck && o.field === field);

test('marks sync, concurrent changes resolve by HLC, a fast clock does not win forever', { timeout: 120000 }, async t => {
    const bin = netdOrSkip(t);
    if (!bin) return;
    const mesh = await makeMesh(bin, 3, { prefix: 'netd-state', env: [{}, {}, { EMU_NETD_TEST_CLOCK_OFFSET_MS: String(10 * 60 * 1000) }] });
    const [a, b, fast] = mesh.devs;
    try {
        await waitFor(async () => (await a.call('peers.list')).filter(p => p.online).length === 2, { timeoutMs: 20000, what: 'A connected to both' });

        // 1. A mark on A appears on B
        await a.call('state.push', { ops: [{ contentKey: 'ck-zelda', field: 'mark', value: 'star' }] });
        const ap = await waitEvent(b, 'state.apply', d => d.ops.some(o => o.contentKey === 'ck-zelda'), 15000);
        const op = ap.ops.find(o => o.contentKey === 'ck-zelda');
        assert.strictEqual(op.value, 'star');
        assert.strictEqual(op.by, a.id);
        assert.strictEqual((await winner(b, 'ck-zelda', 'mark')).value, 'star');
        await waitFor(async () => (await winner(fast, 'ck-zelda', 'mark'))?.value === 'star', { what: 'mark on the third device' });
        assert.ok(!a.events.some(e => e.ev === 'state.apply'), 'a device is not told about its own change');
        // Watch positions may be floats
        await b.call('state.push', { ops: [{ contentKey: 'ck-movie', field: 'watch', value: { positionSec: 812.25, durationSec: 5400.5, watched: false } }] });
        await waitFor(async () => (await winner(a, 'ck-movie', 'watch'))?.value?.positionSec === 812.25, { what: 'watch position on A' });
        // Unknown fields are refused
        await assert.rejects(a.call('state.push', { ops: [{ contentKey: 'ck', field: 'password', value: 1 }] }), e => e.code === 'invalid');

        // 2. Concurrent changes: A and B write the same key at once; all end with the op that has the higher HLC
        await Promise.all([
            a.call('state.push', { ops: [{ contentKey: 'ck-mario', field: 'mark', value: 'backlog' }] }),
            b.call('state.push', { ops: [{ contentKey: 'ck-mario', field: 'mark', value: 'star' }] })
        ]);
        const final = await waitFor(async () => {
            const w = await Promise.all(mesh.devs.map(d => winner(d, 'ck-mario', 'mark')));
            return w.every(x => x && x.hlc === w[0].hlc) && w[0];
        }, { timeoutMs: 15000, what: 'agreement on ck-mario' });
        assert.ok(['backlog', 'star'].includes(final.value));
        assert.strictEqual(final.by, final.hlc.split('.')[2], 'the winner is the author with the higher HLC');

        // 3. The fast device writes first (its HLC is 10 minutes ahead) ...
        await fast.call('state.push', { ops: [{ contentKey: 'ck-metroid', field: 'lastPlayedAt', value: 1700000000000 }] });
        const fastOp = await waitFor(async () => {
            const [x, y] = [await winner(a, 'ck-metroid', 'lastPlayedAt'), await winner(b, 'ck-metroid', 'lastPlayedAt')];
            return x && y && x.by === fast.id && y.by === fast.id && x;
        }, { what: 'fast op everywhere' });
        assert.ok(Number(fastOp.hlc.slice(0, 13)) > Date.now() + 5 * 60 * 1000, 'its HLC really is ahead');
        // ... then B changes it with a normal clock: B's HLC sorts after the fast one (B observed it) and wins everywhere
        await b.call('state.push', { ops: [{ contentKey: 'ck-metroid', field: 'lastPlayedAt', value: 1800000000000 }] });
        const after = await waitFor(async () => {
            const w = await Promise.all(mesh.devs.map(d => winner(d, 'ck-metroid', 'lastPlayedAt')));
            return w.every(x => x && x.by === b.id) && w[0];
        }, { timeoutMs: 15000, what: 'B wins over the fast clock' });
        assert.strictEqual(after.value, 1800000000000);
        assert.ok(after.hlc > fastOp.hlc);
        await waitEvent(fast, 'state.apply', d => d.ops.some(o => o.contentKey === 'ck-metroid' && o.by === b.id), 15000);

        // 4. State survives a restart of B (netd keeps the op log)
        await b.s.stop();
        await b.s.start();
        assert.strictEqual((await winner(b, 'ck-zelda', 'mark')).value, 'star');
    } finally {
        await mesh.stop();
    }
});
