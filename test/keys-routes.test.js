const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const keys = require('../ui/lib/keys');
const { createKeysRoutes } = require('../ui/lib/keys-routes');
const { fakeProdKeys } = require('./keys-test-helpers');

function setup(over = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kr-'));
    const out = {};
    const r = createKeysRoutes({ keys, getDataRoot: () => over.noRoot ? null : root, statusFile: () => path.join(root, 'ks.json'), isGameRunning: () => !!over.running,
        sendJson: (res, code, body) => { res.code = code; res.body = body; }, readJson: async req => req.body, onKeysChanged: () => { out.changed = (out.changed || 0) + 1; } });
    const call = async (method, p, body) => { const res = {}; const url = new URL(p, 'http://x'); const handled = await r.handle(`${method} ${url.pathname}`, url, { method, body }, res); return { handled, ...res }; };
    return { root, call, out };
}

test('status has no key values; import installs and reports; scan only reads names', async () => {
    const s = setup();
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'kr-src-'));
    const prod = fakeProdKeys();
    fs.writeFileSync(path.join(src, 'prod.keys'), prod.text);
    let r = await s.call('GET', '/api/keys/status');
    assert.equal(r.code, 200);
    assert.ok(r.body.messages.some(m => m.id === 'no_keys'));
    r = await s.call('POST', '/api/keys/scan', { dir: src });
    assert.equal(r.body.found[0].kind, 'prod');
    r = await s.call('POST', '/api/keys/import', { path: path.join(src, 'prod.keys'), type: 'prod' });
    assert.equal(r.code, 200);
    assert.equal(s.out.changed, 1);
    r = await s.call('GET', '/api/keys/status');
    assert.equal(r.body.prodKeys.present, true);
    assert.equal(r.body.prodKeys.check.maxGeneration, 10);
    for (const v of prod.values) assert.ok(!JSON.stringify(r.body).includes(v));
});

test('bad input, bad files, a running game and a missing Ryujinx are refused', async () => {
    const s = setup();
    assert.equal((await s.call('POST', '/api/keys/scan', { dir: 'relative' })).code, 400);
    assert.equal((await s.call('POST', '/api/keys/import', { path: '/x', type: 'other' })).code, 400);
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'kr-src-'));
    fs.writeFileSync(path.join(src, 'bad.keys'), 'nonsense');
    const bad = await s.call('POST', '/api/keys/import', { path: path.join(src, 'bad.keys'), type: 'prod' });
    assert.equal(bad.code, 400);
    assert.equal(s.out.changed, undefined);
    assert.equal((await setup({ running: true }).call('POST', '/api/keys/firmware/install', { path: src })).code, 409);
    assert.equal((await setup({ noRoot: true }).call('POST', '/api/keys/import', { path: path.join(src, 'bad.keys'), type: 'prod' })).code, 400);
    assert.equal((await s.call('GET', '/api/other')).handled, false);
});
