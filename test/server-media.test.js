const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), `srv-${p}-`));
const home = tmp('home'), cfgHome = tmp('cfg'), roms = tmp('roms'), media = tmp('media');
process.env.HOME = home; process.env.XDG_CONFIG_HOME = cfgHome; process.env.APPDATA = cfgHome;
process.env.ROMS_DIR = roms; process.env.MEDIA_DIR = media;
fs.mkdirSync(path.join(roms, 'wii'), { recursive: true });
fs.writeFileSync(path.join(roms, 'wii', 'Alpha.iso'), 'alpha bytes');
const put = (rel, data) => { const f = path.join(media, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
const movieFile = put('Movies/Film (2001)/Film.mkv', 'film bytes '.repeat(200));
put('Series/Show/Season 01/Show - S01E01.mkv', 'episode one bytes '.repeat(100));
put('Series/Show/Season 01/Show - S01E02.mkv', 'episode two bytes '.repeat(100));

const server = require('../ui/server');
const cfgDir = path.join(cfgHome, 'all-in-one-emulator');

async function api(port, method, url, body, headers = {}) {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
        method, headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, ...headers }, body: body ? JSON.stringify(body) : undefined
    });
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, body: ct.includes('json') ? await res.json() : await res.text(), headers: res.headers };
}

test('media tiles, file range, progress, rename, marks, settings', async () => {
    const { server: srv, port } = await server.start({ port: 0 });
    try {
        let r = await api(port, 'GET', '/api/games');
        assert.strictEqual(r.status, 200);
        const movie = r.body.games.find(g => g.kind === 'movie');
        const shows = r.body.games.filter(g => g.kind === 'show');
        assert.ok(movie, 'movie tile');
        assert.strictEqual(movie.categoryId, 'movies');
        assert.strictEqual(shows.length, 1);
        assert.strictEqual(shows[0].categoryId, 'series');
        assert.strictEqual(shows[0].unwatched, 2);
        assert.strictEqual(r.body.games[0].kind, 'game', 'games come first');

        r = await api(port, 'GET', `/api/media/${movie.id}/file`, null, { Range: 'bytes=0-9' });
        assert.strictEqual(r.status, 206);

        r = await api(port, 'POST', `/api/media/${movie.id}/progress`, { positionSec: 600, durationSec: 6000, playing: true });
        assert.strictEqual(r.body.watched, false);
        r = await api(port, 'GET', `/api/media/${movie.id}/watch`);
        assert.strictEqual(r.body.positionSec, 600);
        assert.strictEqual(r.body.resumeSec, 595);
        r = await api(port, 'GET', '/api/games');
        const m2 = r.body.games.find(g => g.kind === 'movie');
        assert.ok(Math.abs(m2.progress - 0.1) < 1e-6);
        assert.ok(m2.resume);

        // rename keeps the progress
        fs.renameSync(movieFile, path.join(path.dirname(movieFile), 'Renamed.mkv'));
        r = await api(port, 'GET', '/api/games');
        const m3 = r.body.games.find(g => g.kind === 'movie');
        assert.strictEqual(m3.id, movie.id);
        r = await api(port, 'GET', `/api/media/${movie.id}/watch`);
        assert.strictEqual(r.body.positionSec, 600);

        r = await api(port, 'POST', `/api/media/${movie.id}/start-over`);
        assert.strictEqual((await api(port, 'GET', `/api/media/${movie.id}/watch`)).body.positionSec, 0);
        r = await api(port, 'POST', `/api/media/${movie.id}/progress`, { positionSec: 5600, durationSec: 6000, playing: false });
        assert.strictEqual(r.body.watched, false, 'jumping to the end is not watching it');
        await api(port, 'POST', '/api/media/watched', { itemIds: [movie.id], watched: true });

        // show view, next episode, season marking
        r = await api(port, 'GET', `/api/media/show/${shows[0].id}`);
        assert.strictEqual(r.body.seasons[0].episodes.length, 2);
        const [e1, e2] = r.body.seasons[0].episodes;
        assert.strictEqual(r.body.next, e1.itemId);
        await api(port, 'POST', '/api/media/watched', { itemIds: [e1.itemId], watched: true });
        r = await api(port, 'GET', `/api/media/show/${shows[0].id}`);
        assert.strictEqual(r.body.next, e2.itemId);
        await api(port, 'POST', `/api/media/${e2.itemId}/progress`, { positionSec: 30, durationSec: 100, playing: false });
        r = await api(port, 'GET', '/api/games');
        const st = r.body.games.find(g => g.kind === 'show');
        assert.strictEqual(st.resumeLabel, 'S1 · E2');
        assert.ok(Math.abs(st.progress - 0.3) < 1e-6);

        // marks: star a movie; config.json favourites do not change
        const readCfg = () => { try { return fs.readFileSync(path.join(cfgDir, 'config.json'), 'utf8'); } catch { return ''; } };
        const before = readCfg();
        r = await api(port, 'POST', '/api/favorites', { itemId: movie.id, status: 'star' });
        assert.strictEqual(r.status, 200);
        r = await api(port, 'POST', '/api/favorites', { itemId: shows[0].id, status: 'backlog' });
        assert.strictEqual(r.status, 200);
        r = await api(port, 'GET', '/api/games');
        assert.strictEqual(r.body.games.find(g => g.kind === 'movie').status, 'star');
        assert.strictEqual(r.body.games.find(g => g.kind === 'show').status, 'backlog');
        assert.strictEqual(readCfg(), before);
    } finally { srv.close(); }
});

test('a playing movie tells the app on changes only, and stops after the timeout or playing:false', async () => {
    const calls = [];
    const { server: srv, port } = await server.start({ port: 0, onMediaPlaying: on => calls.push(on), mediaPlayingMs: 300 });
    const wait = ms => new Promise(r => setTimeout(r, ms));
    try {
        const movie = (await api(port, 'GET', '/api/games')).body.games.find(g => g.kind === 'movie');
        const progress = playing => api(port, 'POST', `/api/media/${movie.id}/progress`, { positionSec: 60, durationSec: 6000, playing });
        await progress(true);
        assert.deepStrictEqual(calls, [true]);
        await progress(true);
        assert.deepStrictEqual(calls, [true], 'no call without a change');
        await wait(800);
        assert.deepStrictEqual(calls, [true, false], 'the timeout ends it');
        await progress(true);
        assert.deepStrictEqual(calls, [true, false, true]);
        await progress(false);
        assert.deepStrictEqual(calls, [true, false, true, false], 'playing:false ends it at once');
        await progress(false);
        assert.deepStrictEqual(calls, [true, false, true, false]);
    } finally { srv.close(); }
});

test('settings never expose a TMDB key; with no key the fetch route is refused without network', async () => {
    const { server: srv, port } = await server.start({ port: 0 });
    try {
        let r = await api(port, 'GET', '/api/settings');
        assert.strictEqual(r.body.tmdb.hasKey, false);
        assert.ok(!JSON.stringify(r.body).toLowerCase().includes('"key"'));
        assert.deepStrictEqual(r.body.media, { autoplayNext: true, layout: 'rows', autoDone: true });
        r = await api(port, 'POST', '/api/settings', { media: { autoplayNext: false } });
        r = await api(port, 'GET', '/api/settings');
        assert.strictEqual(r.body.media.autoplayNext, false);
        r = await api(port, 'POST', '/api/media/tmdb/fetch');
        assert.strictEqual(r.status, 400);
        r = await api(port, 'POST', '/api/media/tmdb/key', { key: '' });
        assert.strictEqual(r.body.hasKey, false);
        r = await api(port, 'GET', '/api/media/tmdb/matches');
        assert.strictEqual(r.status, 200);
        assert.ok(r.body.entries.some(e => e.matchKey.startsWith('tv:Show')));
    } finally { srv.close(); }
});

test('GET /api/fixit lists the four video checks first, then the network and keys checks; locate rejects a folder without ffmpeg', async () => {
    const { server: srv, port } = await server.start({ port: 0 });
    try {
        let r = await api(port, 'GET', '/api/fixit');
        assert.deepStrictEqual(r.body.checks.map(c => c.id), ['ffmpeg', 'h264-encoder', 'video-decode', 'hdr', 'netd', 'secrets', 'relay', 'peers', 'clock', 'keys', 'firmware']);
        // with no identity the network checks say 'not set up', never 'fail'
        for (const c of r.body.checks.filter(c => ['secrets', 'relay', 'peers', 'clock'].includes(c.id))) assert.notStrictEqual(c.status, 'fail', c.id);
        r = await api(port, 'POST', '/api/video/ffmpeg/locate', { path: os.tmpdir() });
        assert.strictEqual(r.status, 400);
        r = await api(port, 'POST', '/api/video/ffmpeg/install');
        assert.ok(r.status === 400 || r.status === 200);   // Linux: manual hint
    } finally { srv.close(); }
});

test('auto Done: the last minutes mark it, seeking does not, the setting turns it off', async () => {
    const { server: srv, port } = await server.start({ port: 0 });
    try {
        let r = await api(port, 'GET', '/api/games');
        const movie = r.body.games.find(g => g.kind === 'movie');
        await api(port, 'POST', '/api/media/watched', { itemIds: [movie.id], watched: false });
        await api(port, 'POST', `/api/media/${movie.id}/start-over`, {});
        // seek to 95 % and play a few seconds: not Done
        r = await api(port, 'POST', `/api/media/${movie.id}/progress`, { positionSec: 5700, durationSec: 6000, playing: true });
        assert.strictEqual(r.body.watched, false);
        // play through from 0 in 5-second steps up to the zone (jump in big steps with playing:false does not add played time)
        await api(port, 'POST', `/api/media/${movie.id}/progress`, { positionSec: 0, durationSec: 6000, playing: false });
        for (let p = 5; p <= 3000; p += 5) await api(port, 'POST', `/api/media/${movie.id}/progress`, { positionSec: p, durationSec: 6000, playing: true });
        await api(port, 'POST', `/api/media/${movie.id}/progress`, { positionSec: 5500, durationSec: 6000, playing: false });
        r = await api(port, 'POST', `/api/media/${movie.id}/progress`, { positionSec: 5500, durationSec: 6000, playing: false });
        assert.strictEqual(r.body.watched, true);
        r = await api(port, 'POST', '/api/settings', { media: { autoDone: false } });
        r = await api(port, 'GET', '/api/settings');
        assert.strictEqual(r.body.media.autoDone, false);
    } finally { srv.close(); }
});
