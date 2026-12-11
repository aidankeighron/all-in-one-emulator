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
