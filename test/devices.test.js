const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { createDevices } = require('../ui/lib/devices');

function fakeSupervisor(over = {}) {
    const em = new EventEmitter();
    const sv = {
        st: { state: 'running', running: true, unavailableReason: null, version: '1', wrapBackend: 'os', wrapError: null },
        calls: [],
        status() { return sv.st; }, hasIdentity: () => true, async ensure() {},
        async call(m, p) { sv.calls.push([m, p]); return ({ 'identity.get': { locked: false, deviceId: 'd1' }, 'group.state': { inGroup: false }, 'pair.status': { phase: 'idle' } })[m] || { ok: true }; },
        on: (e, f) => em.on(e, f), emit: (...a) => em.emit(...a), stop: async () => {}
    };
    return Object.assign(sv, over);
}

test('status gathers identity, group and pairing; locked stops early', async () => {
    const sv = fakeSupervisor();
    const d = createDevices({ supervisor: sv });
    const s = await d.status();
    assert.strictEqual(s.running, true);
    assert.strictEqual(s.group.inGroup, false);
    assert.strictEqual(s.pair.phase, 'idle');
    sv.call = async m => (m === 'identity.get' ? { locked: true } : (() => { throw new Error('should stop'); })());
    const l = await d.status();
    assert.strictEqual(l.locked, true);
    assert.strictEqual(l.group, undefined);
});

test('unavailable and disabled netd: status explains, calls throw netd_unavailable', async () => {
    const sv = fakeSupervisor();
    sv.st = { state: 'unavailable', running: false, unavailableReason: 'missing' };
    const d = createDevices({ supervisor: sv });
    const s = await d.status();
    assert.strictEqual(s.running, false);
    assert.strictEqual(s.unavailableReason, 'missing');
    await assert.rejects(() => d.createGroup('x'), e => e.code === 'netd_unavailable');
});

test('events are buffered and long-polled', async () => {
    const sv = fakeSupervisor();
    const d = createDevices({ supervisor: sv });
    sv.emit('event', 'pair.state', { phase: 'x' });
    const first = await d.events(0, 50);
    assert.strictEqual(first.events.length, 1);
    assert.strictEqual(first.events[0].event, 'pair.state');
    const waiting = d.events(first.seq, 2000);
    sv.emit('event', 'group.added', { device: 'z' });
    const next = await waiting;
    assert.strictEqual(next.events[0].event, 'group.added');
    const empty = await d.events(next.seq, 30);
    assert.deepStrictEqual(empty.events, []);
    for (let i = 0; i < 300; i++) sv.emit('event', 'netd.log', { i });
    assert.ok((await d.events(0, 10)).events.length <= 200);
});
