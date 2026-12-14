const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), `srv-${p}-`));
const home = tmp('home');
const cfgHome = tmp('cfg');
const roms = tmp('roms');
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = cfgHome;
process.env.APPDATA = cfgHome;
process.env.ROMS_DIR = roms;
process.env.MEDIA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'media-'));
fs.mkdirSync(path.join(roms, 'wii'), { recursive: true });
fs.mkdirSync(path.join(roms, 'gamecube'), { recursive: true });
for (const n of ['Alpha', 'Bravo']) fs.writeFileSync(path.join(roms, 'wii', `${n}.iso`), `bytes of ${n}`);
fs.writeFileSync(path.join(roms, 'gamecube', 'Charlie.iso'), 'bytes of Charlie');

const server = require('../ui/server');
const cfgDir = path.join(cfgHome, 'all-in-one-emulator');

async function api(port, method, url, body) {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
        method,
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` },
        body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, body: await res.json() };
}

test('items: games carry itemId, kind, categoryId; marks by itemId; GET /api/items/:id', async () => {
    const { server: srv, port } = await server.start({ port: 0 });
    try {
        let r = await api(port, 'GET', '/api/games');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.games.length, 3);
        for (const g of r.body.games) {
            assert.strictEqual(g.itemId, g.id);
            assert.strictEqual(g.kind, 'game');
            assert.strictEqual(g.categoryId, g.console);
            assert.ok('contentKey' in g);
        }
        const bravo = r.body.games.find(g => g.title === 'Bravo');

        r = await api(port, 'POST', '/api/favorites', { itemId: bravo.itemId, status: 'star' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.status, 'star');
        r = await api(port, 'GET', '/api/games');
        assert.strictEqual(r.body.games[0].title, 'Bravo');
        assert.strictEqual(r.body.games[0].status, 'star');
        assert.doesNotMatch(fs.existsSync(path.join(cfgDir, 'config.json')) ? fs.readFileSync(path.join(cfgDir, 'config.json'), 'utf8') : '', /wii\/Bravo\.iso/);   // no longer mirrored (owner OK, S11)
        assert.ok(fs.existsSync(path.join(cfgDir, 'items', 'state.json')));

        r = await api(port, 'POST', '/api/favorites', { itemId: 'nope', status: 'star' });
        assert.strictEqual(r.status, 400);

        r = await api(port, 'GET', `/api/items/${bravo.itemId}`);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.item.id, bravo.itemId);
        assert.strictEqual(r.body.item.path, 'wii/Bravo.iso');
        assert.strictEqual(r.body.state.mark, 'star');

        r = await api(port, 'GET', '/api/items/ffffffffffff');
        assert.strictEqual(r.status, 404);
    } finally {
        srv.close();
    }
});
