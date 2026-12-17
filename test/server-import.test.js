const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), `srv-${p}-`));
const home = tmp('home');
const cfgHome = tmp('cfg');
const roms = tmp('roms');
const media = tmp('media');
const watched = tmp('watched');
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = cfgHome;
process.env.APPDATA = cfgHome;
process.env.ROMS_DIR = roms;
process.env.MEDIA_DIR = media;

const server = require('../ui/server');

async function api(port, method, url, body) {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
        method,
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` },
        body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, body: await res.json() };
}
const old = f => { const t = new Date(Date.now() - 10 * 60 * 1000); fs.utimesSync(f, t, t); };

test('import: scan, review, commit, undo', async () => {
    const wii = Buffer.alloc(0x100); wii.writeUInt32BE(0x5d1c9ea3, 0x18);
    fs.mkdirSync(path.join(watched, 'sub'));
    const files = {
        game: path.join(watched, 'Fake Game (USA).iso'),
        movie: path.join(watched, 'The.Matrix.1999.1080p.mkv'),
        ep: path.join(watched, 'sub', 'Some.Show.S02E03.mkv'),
        sub: path.join(watched, 'The.Matrix.1999.1080p.srt'),
        fresh: path.join(watched, 'Still.Copying.2020.mkv'),
    };
    fs.writeFileSync(files.game, wii);
    fs.writeFileSync(files.movie, 'movie bytes');
    fs.writeFileSync(files.ep, 'episode bytes');
    fs.writeFileSync(files.sub, '1\n00:00:01,000 --> 00:00:02,000\nhi\n');
    fs.writeFileSync(files.fresh, 'new');
    for (const f of [files.game, files.movie, files.ep, files.sub]) old(f);

    const { server: srv, port } = await server.start({ port: 0 });
    try {
        let r = await api(port, 'POST', '/api/import/watched/add', { path: watched });
        assert.strictEqual(r.status, 200);
        r = await api(port, 'POST', '/api/import/scan');
        assert.strictEqual(r.body.added, 3);                       // the file touched just now waits
        r = await api(port, 'GET', '/api/import/review');
        assert.strictEqual(r.body.candidates.length, 3);
        assert.ok(r.body.candidates.every(c => c.decision === 'move'));
        const movie = r.body.candidates.find(c => c.guess.kind === 'movie');
        assert.strictEqual(movie.companions.length, 1);

        // nothing has moved yet
        assert.ok(fs.existsSync(files.game));

        r = await api(port, 'POST', '/api/import/review/commit', { wait: true });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.failed, []);
        assert.ok(fs.existsSync(path.join(roms, 'wii', 'Fake Game (USA).iso')));
        assert.ok(fs.existsSync(path.join(media, 'Movies', 'The Matrix (1999)', 'The.Matrix.1999.1080p.mkv')));
        assert.ok(fs.existsSync(path.join(media, 'Movies', 'The Matrix (1999)', 'The.Matrix.1999.1080p.srt')));
        assert.ok(fs.existsSync(path.join(media, 'Series', 'Some Show', 'Season 02', 'Some.Show.S02E03.mkv')));
        assert.ok(!fs.existsSync(files.game));
        assert.ok(fs.existsSync(files.fresh));
        assert.ok(!fs.existsSync(files.movie));                              // same volume: the file was renamed into place, so nothing is left behind

        r = await api(port, 'GET', '/api/games');
        const game = r.body.games.find(g => g.title.startsWith('Fake Game'));
        assert.ok(game);
        const itemId = game.itemId;
        await api(port, 'POST', '/api/import/scan');
        r = await api(port, 'GET', '/api/games');
        assert.strictEqual(r.body.games.find(g => g.title.startsWith('Fake Game')).itemId, itemId);

        r = await api(port, 'GET', '/api/import/recent');
        assert.ok(r.body.recent.length >= 3);
    } finally { srv.close(); }
});

test('fs list endpoint and settings: media dir', async () => {
    const { server: srv, port } = await server.start({ port: 0 });
    try {
        let r = await api(port, 'GET', `/api/fs/list?path=${encodeURIComponent(watched)}`);
        assert.strictEqual(r.status, 200);
        assert.ok(Array.isArray(r.body.entries));
        r = await api(port, 'GET', '/api/fs/list?path=relative');
        assert.strictEqual(r.status, 400);
        r = await api(port, 'POST', '/api/settings', { mediaDir: 'nope' });
        assert.strictEqual(r.status, 400);
    } finally { srv.close(); }
});

test('import: undo puts a moved file back', async () => {
    const dir = tmp('watched2');
    const f = path.join(dir, 'Another.Movie.2001.mkv');
    fs.writeFileSync(f, 'undo me'); old(f);
    const { server: srv, port } = await server.start({ port: 0 });
    try {
        await api(port, 'POST', '/api/import/watched/add', { path: dir });
        await api(port, 'POST', '/api/import/scan');
        await api(port, 'POST', '/api/import/review/commit', { wait: true });
        const dest = path.join(media, 'Movies', 'Another Movie (2001)', 'Another.Movie.2001.mkv');
        assert.ok(fs.existsSync(dest));
        const recent = (await api(port, 'GET', '/api/import/recent')).body.recent;
        const job = recent.find(r => r.dest === dest).job;
        const r = await api(port, 'POST', '/api/import/undo', { job });
        assert.strictEqual(r.status, 200);
        assert.ok(fs.existsSync(f));
        assert.ok(!fs.existsSync(dest));
    } finally { srv.close(); }
});

test('import: the automatic sort moves what is sure, only that, and can be turned off', async () => {
    const dir = tmp('watched3');
    const sure = path.join(dir, 'Auto.Sorted.Movie.2010.mkv');
    const keep = path.join(dir, 'Auto.Sorted.Other.2011.mkv');
    const fresh = path.join(dir, 'Still.Copying.2012.mkv');
    for (const f of [sure, keep, fresh]) fs.writeFileSync(f, 'bytes ' + path.basename(f));
    old(sure); old(keep);
    const { server: srv, port } = await server.start({ port: 0 });
    try {
        await api(port, 'POST', '/api/import/watched/add', { path: dir });
        let r = await api(port, 'POST', '/api/settings', { import: { autoSort: false } });
        assert.strictEqual(r.status, 200);
        assert.strictEqual((await api(port, 'GET', '/api/settings')).body.import.autoSort, false);
        r = await api(port, 'POST', '/api/import/scan', { auto: true });
        assert.ok(!r.body.sorting);                                   // off: nothing moves by itself
        assert.ok(fs.existsSync(sure));
        await api(port, 'POST', '/api/settings', { import: { autoSort: true } });
        r = await api(port, 'POST', '/api/import/scan', { auto: true });
        assert.ok(r.body.sorting >= 2);                                // (earlier tests may have left sure files in the queue too)
        for (let i = 0; i < 50 && fs.existsSync(sure); i++) await new Promise(res => setTimeout(res, 100));
        assert.ok(!fs.existsSync(sure));
        assert.ok(fs.existsSync(path.join(media, 'Movies', 'Auto Sorted Movie (2010)', 'Auto.Sorted.Movie.2010.mkv')));
        assert.ok(fs.existsSync(fresh));                              // still being copied: left alone
    } finally { srv.close(); }
});

test('import: committing with ids moves only those files', async () => {
    const dir = tmp('watched4');
    const a = path.join(dir, 'Only.This.One.2005.mkv'), b = path.join(dir, 'Not.This.One.2006.mkv');
    fs.writeFileSync(a, 'a'); fs.writeFileSync(b, 'b'); old(a); old(b);
    const { server: srv, port } = await server.start({ port: 0 });
    try {
        await api(port, 'POST', '/api/import/watched/add', { path: dir });
        await api(port, 'POST', '/api/import/scan');
        const cands = (await api(port, 'GET', '/api/import/review')).body.candidates.filter(c => c.source.startsWith(dir));
        const first = cands.find(c => c.source === a);
        await api(port, 'POST', '/api/import/review/commit', { wait: true, ids: [first.id] });
        assert.ok(!fs.existsSync(a));
        assert.ok(fs.existsSync(b));
    } finally { srv.close(); }
});
