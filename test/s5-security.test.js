// S5 security review (plans/console-platform/research.md "S5 security review (2026-12-11)"): checks added with the
// fixes. Log redaction of base64url secrets, route input validation, and that the pairing QR (an SVG from netd) is
// only ever shown as an <img> data URL, where SVG script cannot run.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { redact } = require('../ui/lib/netd/supervisor');
const { createDeviceRoutes } = require('../ui/lib/devices-routes');

test('log redaction masks hex and base64url secrets but keeps device ids', () => {
    const b64 = crypto.randomBytes(32).toString('base64url');          // 43 chars, like a wrapped key / seed
    const b64long = crypto.randomBytes(64).toString('base64url');       // 86 chars, like a signature
    const hex = crypto.randomBytes(32).toString('hex');
    const deviceId = 'awtua5zndwdricluco53gebarsevlxsrdkj52qg5go2uja7xwf2a';
    const out = redact(`seed ${b64} sig ${b64long} token ${hex} peer ${deviceId} short abc-123_x`);
    for (const s of [b64, b64long, hex]) assert.ok(!out.includes(s), 'a secret-looking run reached the log');
    assert.ok(out.includes(deviceId), 'device ids stay readable');
    assert.ok(out.includes('abc-123_x'));
    assert.strictEqual(redact('/home/user/some/path.txt'), '/home/user/some/path.txt');
});

test('pairing code route accepts digits only, never an object turned into text', async () => {
    const seen = [];
    const devices = { enterCode: async (id, code) => { seen.push(code); return { ok: true }; } };
    const routes = createDeviceRoutes({ devices, sendJson: (res, c, b) => { res.code = c; res.body = b; }, readJson: req => Promise.resolve(req.body) });
    const post = async body => {
        const url = new URL('/api/devices/pair/code', 'http://localhost');
        const res = {};
        await routes.handle('POST /api/devices/pair/code', url, { method: 'POST', body }, res);
        return res.code;
    };
    assert.strictEqual(await post({ sessionId: 's', code: { a: 1 } }), 400);
    assert.strictEqual(await post({ sessionId: 's', code: ['12345678'] }), 400);
    assert.strictEqual(await post({ sessionId: 's', code: '1234abcd' }), 400);
    assert.strictEqual(await post({ sessionId: 's', code: '1'.repeat(33) }), 400);
    assert.strictEqual(await post({ sessionId: 's', code: '1234 5678' }), 200);
    assert.deepStrictEqual(seen, ['1234 5678']);
});

test('devicesui shows the netd QR SVG only as an <img> data URL and renders names as text', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'assets', 'devicesui.js'), 'utf8');
    const qrLines = src.split('\n').filter(l => l.includes('qrSvg'));
    assert.ok(qrLines.length > 0);
    for (const l of qrLines) {
        assert.ok(/p\.qrSvg\)? *\{?$|img\.src = 'data:image\/svg\+xml;charset=utf-8,' \+ encodeURIComponent\(p\.qrSvg\)/.test(l.trim()) || /if \(.*p\.qrSvg\)/.test(l),
            `qrSvg used outside an <img> data URL: ${l.trim()}`);
    }
    // The only innerHTML is the static panel template (no ${...} interpolation); no insertAdjacentHTML / outerHTML.
    const html = src.match(/\.innerHTML\s*=\s*`[^`]*`/g) || [];
    assert.strictEqual((src.match(/\.innerHTML\s*=/g) || []).length, html.length, 'innerHTML set from a non-literal');
    for (const h of html) assert.ok(!h.includes('${'), 'innerHTML template interpolates data');
    assert.ok(!/insertAdjacentHTML|outerHTML|document\.write/.test(src));
});
