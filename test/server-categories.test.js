const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), `srv-${p}-`));
const cfgHome = tmp('cfg');
const roms = tmp('roms');
process.env.HOME = tmp('home');
process.env.XDG_CONFIG_HOME = cfgHome;
process.env.APPDATA = cfgHome;
process.env.ROMS_DIR = roms;
process.env.MEDIA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'media-'));
for (const f of ['wii', 'switch']) fs.mkdirSync(path.join(roms, f), { recursive: true });
fs.writeFileSync(path.join(roms, 'wii', 'Alpha.iso'), 'a');
fs.writeFileSync(path.join(roms, 'switch', 'Beta.nsp'), 'b');

const server = require('../ui/server');
const get = async (port, url) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { headers: { Origin: `http://127.0.0.1:${port}` } });
    return { status: res.status, body: await res.json() };
};

test('categories: /api/games and /api/categories agree and every game has a known categoryId', async () => {
    const { server: srv, port } = await server.start({ port: 0 });
    try {
        const g = await get(port, '/api/games');
        const c = await get(port, '/api/categories');
        assert.strictEqual(c.status, 200);
        assert.strictEqual(c.body.schemaVersion, 1);
        assert.deepStrictEqual(g.body.categories, c.body.categories);
        const ids = new Set(c.body.categories.map(x => x.id));
        assert.ok(ids.has('everything') && ids.has('wii') && ids.has('switch'));
        assert.ok(g.body.games.length >= 2);
        for (const game of g.body.games) assert.ok(ids.has(game.categoryId), `${game.path} -> ${game.categoryId}`);
    } finally { srv.close(); }
});
