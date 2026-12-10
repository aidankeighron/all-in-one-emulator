const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { createFfmpeg } = require('../ui/lib/video/ffmpeg');
const { createProber } = require('../ui/lib/video/probe');
const { createSubs } = require('../ui/lib/video/subs');
const { createJobQueue } = require('../ui/lib/video/jobs');
const { createVideoRoutes } = require('../ui/lib/video/routes');
const { serveFile } = require('../ui/lib/serve');
const { ffmpegOrSkip, tmpDir, makeClip } = require('./video-fixtures');

function sendJson(res, status, body) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); return true; }
function readJson(req) { return new Promise(r => { let d = ''; req.on('data', c => { d += c; }); req.on('end', () => r(d ? JSON.parse(d) : {})); }); }

async function setup(t, files) {
    const dir = tmpDir('routes');
    const cacheBase = path.join(dir, 'cache');
    const ffmpeg = createFfmpeg({});
    const recs = {};
    for (const [id, abs] of Object.entries(files(dir))) recs[id] = { abs, contentKey: `q1:${id}`, title: id };
    const routes = createVideoRoutes({
        resolve: async id => recs[id] || null, ffmpeg, prober: createProber({ ffmpeg, cacheBase }),
        streamer: { startFor: async ({ startSec }) => startSec, serve: async (req, res) => { res.writeHead(200); res.end('stream'); } },
        subs: createSubs({ ffmpeg, cacheBase }), jobs: createJobQueue({}), cacheBase, serveFile, sendJson, readJson
    });
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://x');
        try { if (!(await routes.handle(`${req.method} ${url.pathname}`, url, req, res))) sendJson(res, 404, { error: 'no route' }); } catch (e) { sendJson(res, 500, { error: e.message }); }
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (u, init) => { const r = await fetch(base + u, init); const ct = r.headers.get('content-type') || ''; return { status: r.status, body: ct.includes('json') ? await r.json() : await r.text(), headers: r.headers }; };
    const post = (u, b) => get(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
    return { get, post, dir };
}

const CAPS = { caps: { video: { h264: true }, audio: { aac: true, ac3: true }, containers: { mp4: true, webm: true, mkv: false } } };

test('unknown id is 404', async t => {
    const { get } = await setup(t, () => ({}));
    assert.strictEqual((await get('/api/media/nope/play')).status, 404);
});

test('MP4 H.264/AAC is direct; /file answers Range; MKV AC-3 is remux; playback-error downgrades and sticks', async t => {
    if (!ffmpegOrSkip(t)) return;
    const { get, post } = await setup(t, dir => ({
        mp4: makeClip(dir, { container: 'mp4', audio: 'aac', name: 'a', srt: false }),
        mkv: makeClip(dir, { container: 'mkv', audio: 'ac3', name: 'b' })
    }));
    assert.deepStrictEqual((await post('/api/video/caps', CAPS)).body, { ok: true });
    const direct = await get('/api/media/mp4/play');
    assert.strictEqual(direct.body.mode, 'direct');
    assert.strictEqual(direct.body.url, '/api/media/mp4/file');
    const file = await get('/api/media/mp4/file', { headers: { Range: 'bytes=0-99' } });
    assert.strictEqual(file.status, 206);
    const mkv = await get('/api/media/mkv/play');
    assert.strictEqual(mkv.body.mode, 'remux');
    assert.match(mkv.body.url, /\/api\/media\/mkv\/stream/);
    assert.strictEqual(mkv.body.subtitleTracks.length, 2); // embedded SRT + the clip's sidecar .srt
    // forced AC-3 can never be played directly even if the renderer claims it
    const err = await post('/api/media/mp4/playback-error', { mode: 'direct' });
    assert.strictEqual(err.body.mode, 'remux');
    assert.strictEqual((await get('/api/media/mp4/play')).body.mode, 'remux');
});

test('subs: /subs/0.vtt with shift; stream-start and stream use the streamer', async t => {
    if (!ffmpegOrSkip(t)) return;
    const { get, post } = await setup(t, dir => ({ mkv: makeClip(dir, { container: 'mkv', audio: 'ac3' }) }));
    await post('/api/video/caps', CAPS);
    const vtt = await get('/api/media/mkv/subs/0.vtt?shift=-1');
    assert.strictEqual(vtt.status, 200);
    assert.match(vtt.body, /^WEBVTT/);
    assert.match(vtt.body, /Hello clip/);
    assert.match(vtt.body, /00:00:00\.0\d\d --> 00:00:00\.2\d\d|00:00:00\.000 --> 00:00:00\.2\d\d/);
    assert.strictEqual((await get('/api/media/mkv/stream-start?start=3.3')).body.startSec, 3.3);
    assert.strictEqual((await get('/api/media/mkv/stream?start=0')).body, 'stream');
    assert.strictEqual((await get('/api/media/mkv/subs/9.vtt')).status, 404);
});

test('status reports ffmpeg and caps', async t => {
    const { get, post } = await setup(t, () => ({}));
    assert.strictEqual((await get('/api/video/status')).body.capsReported, false);
    await post('/api/video/caps', CAPS);
    const s = (await get('/api/video/status')).body;
    assert.strictEqual(s.capsReported, true);
    assert.strictEqual(typeof s.ffmpeg.found, 'boolean');
});

test('the real server refuses a caps POST from another origin', async () => {
    const os = require('os');
    const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), `vr-${p}-`));
    const cfg = tmp('cfg');
    process.env.HOME = tmp('home'); process.env.XDG_CONFIG_HOME = cfg; process.env.APPDATA = cfg;
    process.env.ROMS_DIR = tmp('roms'); process.env.MEDIA_DIR = tmp('media');
    const server = require('../ui/server');
    const { server: srv, port } = await server.start({ port: 0 });
    try {
        const bad = await fetch(`http://127.0.0.1:${port}/api/video/caps`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' }, body: '{}' });
        assert.ok(bad.status >= 400);
        const ok = await fetch(`http://127.0.0.1:${port}/api/video/status`, { headers: { Origin: `http://127.0.0.1:${port}` } });
        assert.strictEqual(ok.status, 200);
        assert.strictEqual(typeof (await ok.json()).ffmpeg.found, 'boolean');
    } finally { srv.close(); }
});
