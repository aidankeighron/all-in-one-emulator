const test = require('node:test');
const assert = require('node:assert');
const { Readable } = require('stream');
const { createDeviceRoutes } = require('../ui/lib/devices-routes');

function harness(devices) {
    const out = [];
    const sendJson = (res, code, body) => { res.code = code; res.body = body; out.push([code, body]); };
    const readJson = req => Promise.resolve(req.body || {});
    return { routes: createDeviceRoutes({ devices, sendJson, readJson }), out };
}
const call = async (h, method, p, body) => {
    const url = new URL(p, 'http://localhost');
    const res = {};
    const handled = await h.routes.handle(`${method} ${url.pathname}`, url, { method, body }, res);
    return { handled, code: res.code, body: res.body };
};
const err = (code, message = 'x') => Object.assign(new Error(message), { code });

test('other paths are not handled', async () => {
    const h = harness({});
    assert.strictEqual((await call(h, 'GET', '/api/games')).handled, false);
    assert.strictEqual((await call(h, 'POST', '/api/devices/nope', {})).handled, false);
});

test('status, group, pairing calls pass through and validate input', async () => {
    const seen = [];
    const d = new Proxy({}, { get: (_, k) => async (...a) => { seen.push([k, ...a]); return { k }; } });
    const h = harness(d);
    assert.strictEqual((await call(h, 'GET', '/api/devices/status')).code, 200);
    assert.strictEqual((await call(h, 'POST', '/api/devices/group', {})).code, 400);
    assert.strictEqual((await call(h, 'POST', '/api/devices/group', { groupName: 'Home' })).code, 200);
    assert.strictEqual((await call(h, 'POST', '/api/devices/pair/start', { mode: 'x' })).code, 400);
    assert.strictEqual((await call(h, 'POST', '/api/devices/pair/start', { mode: 'qr' })).code, 200);
    assert.strictEqual((await call(h, 'POST', '/api/devices/pair/code', { sessionId: 's' })).code, 400);
    assert.strictEqual((await call(h, 'POST', '/api/devices/pair/code', { sessionId: 's', code: '12345678' })).code, 200);
    assert.strictEqual((await call(h, 'POST', '/api/devices/pair/decide', { accept: 'yes' })).code, 400);
    assert.strictEqual((await call(h, 'POST', '/api/devices/pair/decide', { accept: true })).code, 200);
    assert.strictEqual((await call(h, 'POST', '/api/devices/remove', { deviceId: 'abc', cutoffHlc: 5 })).code, 400);
    assert.strictEqual((await call(h, 'POST', '/api/devices/remove', { deviceId: 'abc' })).code, 200);
    assert.strictEqual((await call(h, 'GET', '/api/devices/added-by/abc')).code, 200);
    assert.strictEqual((await call(h, 'GET', '/api/devices/added-by/a%20b')).handled, false);
    assert.deepStrictEqual(seen.find(s => s[0] === 'createGroup'), ['createGroup', 'Home']);
    assert.deepStrictEqual(seen.find(s => s[0] === 'enterCode'), ['enterCode', 's', '12345678']);
});

test('netd errors map to 503, 423 and 400', async () => {
    const mk = e => harness({ status: async () => { throw e; } });
    assert.strictEqual((await call(mk(err('netd_unavailable', 'missing')), 'GET', '/api/devices/status')).code, 503);
    assert.strictEqual((await call(mk(err('disconnected')), 'GET', '/api/devices/status')).code, 503);
    const locked = await call(mk(err('locked')), 'GET', '/api/devices/status');
    assert.strictEqual(locked.code, 423);
    assert.deepStrictEqual(locked.body, { error: 'locked' });
    const bad = await call(mk(err('already_in_group', 'x'.repeat(500))), 'GET', '/api/devices/status');
    assert.strictEqual(bad.code, 400);
    assert.strictEqual(bad.body.error, 'already_in_group');
    assert.ok(bad.body.message.length <= 200);
});

// ---- /api/devices/{peers,catalog,settings} and /api/downloads/* ----
function dlHarness(devices, downloads) {
    const sendJson = (res, code, body) => { res.code = code; res.body = body; };
    return { routes: createDeviceRoutes({ devices, downloads, sendJson, readJson: req => Promise.resolve(req.body || {}) }) };
}
const SHA = 'a'.repeat(64);

test('peers, catalog and settings: reads pass through; a settings change only takes the known fields', async () => {
    const seen = [];
    const d = { peers: async () => [{ deviceId: 'p1' }], catalog: async () => [{ sha256: SHA }], settings: async () => ({ relays: [] }), setSettings: async p => { seen.push(p); return { ...p }; } };
    const h = harness(d);
    assert.deepStrictEqual((await call(h, 'GET', '/api/devices/peers')).body, [{ deviceId: 'p1' }]);
    assert.deepStrictEqual((await call(h, 'GET', '/api/devices/catalog')).body, [{ sha256: SHA }]);
    assert.deepStrictEqual((await call(h, 'GET', '/api/devices/settings')).body, { relays: [] });
    const r = await call(h, 'POST', '/api/devices/settings', { pauseWhilePlaying: 1, evil: 'x', manualAddrs: ['1.2.3.4:5'] });
    assert.strictEqual(r.code, 200);
    assert.deepStrictEqual(seen[0], { pauseWhilePlaying: true, manualAddrs: ['1.2.3.4:5'] });
    const down = harness({ peers: async () => { throw err('not_running', 'netd is not running'); } });
    assert.ok((await call(down, 'GET', '/api/devices/peers')).code >= 400);
});

test('/api/downloads: list, start (validates, checks the catalog and that a source is online), cancel, front, retry, clear', async () => {
    const calls = [];
    const dl = { list: () => [{ id: 'j1' }], enqueue: async e => { calls.push(['enqueue', e.sha256]); if (e.title === 'taken') throw err('name_taken', 'A different file already has this name here.'); return { id: 'j2' }; },
        cancel: async id => { calls.push(['cancel', id]); return { id, state: 'cancelled' }; }, front: id => { calls.push(['front', id]); return { id }; },
        retry: id => { calls.push(['retry', id]); return { id }; }, clearFinished: () => calls.push(['clear']) };
    const devices = { catalog: async () => [{ sha256: SHA, title: 'ok', sources: [{ online: true }] }, { sha256: 'b'.repeat(64), title: 'off', sources: [{ online: false }] }, { sha256: 'c'.repeat(64), title: 'taken', sources: [{ online: true }] }] };
    const h = dlHarness(devices, dl);
    assert.deepStrictEqual((await call(h, 'GET', '/api/downloads')).body, { jobs: [{ id: 'j1' }] });
    assert.strictEqual((await call(h, 'POST', '/api/downloads/start', {})).code, 400);
    assert.strictEqual((await call(h, 'POST', '/api/downloads/start', { sha256: 'd'.repeat(64) })).code, 404);
    assert.strictEqual((await call(h, 'POST', '/api/downloads/start', { sha256: 'b'.repeat(64) })).code, 409);
    const taken = await call(h, 'POST', '/api/downloads/start', { sha256: 'c'.repeat(64) });
    assert.strictEqual(taken.code, 400);
    assert.strictEqual(taken.body.error, 'name_taken');
    assert.deepStrictEqual((await call(h, 'POST', '/api/downloads/start', { sha256: SHA })).body, { id: 'j2' });
    await call(h, 'POST', '/api/downloads/cancel', { id: 'j1' });
    await call(h, 'POST', '/api/downloads/front', { id: 'j1' });
    await call(h, 'POST', '/api/downloads/retry', { id: 'j1' });
    assert.deepStrictEqual((await call(h, 'POST', '/api/downloads/cancel', {})).body, {}, 'no id: nothing happens');
    await call(h, 'POST', '/api/downloads/clear', {});
    assert.deepStrictEqual(calls.map(c => c.join(':')), ['enqueue:' + 'c'.repeat(64), 'enqueue:' + SHA, 'cancel:j1', 'front:j1', 'retry:j1', 'clear']);
    assert.strictEqual((await call(h, 'POST', '/api/downloads/nope', {})).handled, false);
    assert.strictEqual((await call(harness({}), 'GET', '/api/downloads')).handled, false, 'no queue: not handled');
});
