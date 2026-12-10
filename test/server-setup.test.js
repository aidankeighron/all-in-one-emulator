const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), `srv-${p}-`));
process.env.HOME = tmp('home');
process.env.XDG_CONFIG_HOME = tmp('cfg');
process.env.APPDATA = process.env.XDG_CONFIG_HOME;
process.env.ROMS_DIR = path.join(tmp('r'), 'ROMs');
process.env.MEDIA_DIR = tmp('media');
delete process.env.APPIMAGE;

const server = require('../ui/server');

test('setup: status, create the games folder, finish once', async () => {
    const { server: srv, port } = await server.start({ port: 0 });
    const call = async (method, url) => {
        const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` }, body: method === 'POST' ? '{}' : undefined });
        return { status: r.status, body: await r.json() };
    };
    try {
        let r = await call('GET', '/api/setup');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.done, false);
        assert.strictEqual(r.body.items.find(i => i.id === 'roms').state, 'todo');
        r = await call('POST', '/api/setup/roms');
        assert.strictEqual(r.body.items.find(i => i.id === 'roms').state, 'ok');
        assert.ok(fs.existsSync(process.env.ROMS_DIR));
        assert.strictEqual((await call('POST', '/api/setup/appimage')).status, 400);     // not an AppImage here
        r = await call('POST', '/api/setup/done');
        assert.strictEqual(r.body.done, true);
        assert.strictEqual((await call('GET', '/api/setup')).body.done, true);
    } finally { await new Promise(res => srv.close(res)); }
});
