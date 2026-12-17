const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), `fonts-${p}-`));
process.env.HOME = tmp('home');
process.env.XDG_CONFIG_HOME = tmp('cfg');
process.env.APPDATA = process.env.XDG_CONFIG_HOME;
process.env.ROMS_DIR = tmp('roms');
process.env.MEDIA_DIR = tmp('media');
process.env.EMU_NO_DAEMON = '1';
process.env.EMU_NO_HOTKEY = '1';

const server = require('../ui/server');
const assets = path.join(__dirname, '..', 'ui', 'assets');
const css = fs.readFileSync(path.join(assets, 'wii-menu.css'), 'utf8');
const fontUrls = [...css.matchAll(/@font-face\s*{[^}]*?url\("([^"]+)"\)/g)].map(m => m[1]);

test('the menu bundles Nunito: every @font-face file is in the app and is a real WOFF2 font', () => {
    assert.ok(fontUrls.length >= 1, 'wii-menu.css declares Nunito');
    assert.ok(/font-family:\s*"Nunito"/.test(css));
    assert.ok(fs.existsSync(path.join(assets, 'fonts', 'OFL.txt')), 'the font licence ships with it');
    for (const url of fontUrls) {
        const file = path.join(assets, url);
        assert.ok(fs.existsSync(file), `${url} exists`);
        assert.strictEqual(fs.readFileSync(file).subarray(0, 4).toString('latin1'), 'wOF2', `${url} is WOFF2`);
    }
});

test('the server serves the bundled fonts with a font content type', async () => {
    const { server: srv, port } = await server.start({ port: 0 });
    try {
        for (const url of fontUrls) {
            const res = await fetch(`http://127.0.0.1:${port}/assets/${url}`);
            assert.strictEqual(res.status, 200, url);
            assert.strictEqual(res.headers.get('content-type'), 'font/woff2');
            assert.strictEqual(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString('latin1'), 'wOF2');
        }
    } finally { srv.close(); }
});
