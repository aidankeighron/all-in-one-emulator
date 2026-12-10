const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');
const { execFileSync } = require('child_process');
const { createStreamer, buildArgs } = require('../ui/lib/video/stream');
const { createFfmpeg } = require('../ui/lib/video/ffmpeg');
const { createProber } = require('../ui/lib/video/probe');
const { ffmpegOrSkip, findFfmpeg, tmpDir, makeClip } = require('./video-fixtures');

const PROBE = {
    schemaVersion: 1, contentKey: 'q1:x', container: 'mkv', durationSec: 60,
    video: [{ index: 0, codec: 'h264', width: 1920, height: 1080, hdr: false, bitDepth: 8 }],
    audio: [{ index: 1, codec: 'ac3', channels: 2, default: true }, { index: 2, codec: 'dts', channels: 6 }, { index: 3, codec: 'aac', channels: 2 }],
    subs: [{ index: 4, codec: 'hdmv_pgs_subtitle', text: false, forced: false }], sidecarSubs: []
};
const val = (args, flag) => args[args.indexOf(flag) + 1];

// ---- Pure argument building (no ffmpeg needed) ----

test('buildArgs remux: copy video, AAC stereo, fMP4 to stdout, no scaling', () => {
    const a = buildArgs({ abs: '/m/x.mkv', probe: PROBE, plan: { mode: 'remux', audioIndex: 1, subtitleTracks: [] }, startSec: 3 });
    assert.strictEqual(val(a, '-ss'), '3.135', 'seeks just past the keyframe so ffmpeg lands on it');
    assert.ok(a.indexOf('-ss') < a.indexOf('-i'), 'input seek');
    assert.strictEqual(val(buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'remux', audioIndex: 1 }, startSec: 0 }), '-ss'), '0');
    assert.strictEqual(val(a, '-c:v'), 'copy');
    assert.deepStrictEqual(a.filter(x => x === '-map').length, 2);
    assert.ok(a.includes('0:0') && a.includes('0:1'));
    assert.strictEqual(val(a, '-c:a'), 'aac');
    assert.strictEqual(val(a, '-ac'), '2');
    assert.strictEqual(val(a, '-movflags'), 'frag_keyframe+empty_moov+default_base_moof');
    assert.strictEqual(a[a.length - 1], 'pipe:1');
    assert.ok(a.includes('-sn') && a.includes('-dn'));
    assert.ok(!a.join(' ').includes('scale='), 'never scales');
});

test('buildArgs audio: 6 channels -> 5.1 AAC, AAC is copied', () => {
    const six = buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'remux', audioIndex: 2 } });
    assert.strictEqual(val(six, '-ac'), '6');
    assert.strictEqual(val(six, '-b:a'), '384k');
    const aac = buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'remux', audioIndex: 3 } });
    assert.strictEqual(val(aac, '-c:a'), 'copy');
});

test('buildArgs transcode: libx264 quality, yuv420p, same resolution', () => {
    const a = buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'transcode', audioIndex: 1, encoder: 'libx264' }, startSec: 3.3 });
    assert.strictEqual(val(a, '-ss'), '3.3');
    assert.strictEqual(val(a, '-c:v'), 'libx264');
    assert.strictEqual(val(a, '-preset'), 'veryfast');
    assert.strictEqual(val(a, '-crf'), '20');
    assert.strictEqual(val(a, '-pix_fmt'), 'yuv420p');
    assert.strictEqual(val(a, '-filter_complex'), '[0:0]format=yuv420p[vout]');
    assert.ok(!/scale=/.test(a.join(' ')));
});

test('buildArgs tone-map: libplacebo, zscale, none', () => {
    const lp = buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'transcode', audioIndex: 1, encoder: 'libx264', toneMap: 'libplacebo' } });
    assert.strictEqual(val(lp, '-init_hw_device'), 'vulkan');
    assert.match(val(lp, '-filter_complex'), /^\[0:0\]libplacebo=tonemapping=auto:[^[]*,format=yuv420p\[vout\]$/);
    const z = buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'transcode', audioIndex: 1, encoder: 'libx264', toneMap: 'zscale' } });
    assert.match(val(z, '-filter_complex'), /zscale=t=linear.*tonemap=hable.*zscale=t=bt709/);
    assert.ok(!z.includes('-init_hw_device'));
    assert.ok(!/scale=\d|zscale=w|zscale=s/.test(val(z, '-filter_complex')), 'zscale does not resize');
    const none = buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'transcode', audioIndex: 1, encoder: 'libx264' } });
    assert.ok(!/tonemap|libplacebo/.test(none.join(' ')));
    const remux = buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'remux', audioIndex: 1, toneMap: 'zscale' } });
    assert.ok(!/tonemap/.test(remux.join(' ')), 'remux never filters');
});

test('buildArgs burn-in: overlay of the chosen image track, after tone-map', () => {
    const tracks = [{ n: 0, label: 'English (burned in, slower)', burnIn: true }, { n: 1, label: 'PGS', burnIn: true, streamIndex: 4 }];
    const a = buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'transcode', audioIndex: 1, encoder: 'libx264', subtitleTracks: tracks } });
    assert.strictEqual(val(a, '-filter_complex'), '[0:0][0:4]overlay,format=yuv420p[vout]');
    const tm = buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'transcode', audioIndex: 1, encoder: 'libx264', toneMap: 'zscale', subtitleTracks: tracks } });
    assert.match(val(tm, '-filter_complex'), /^\[0:0\]zscale.*\[base\];\[base\]\[0:4\]overlay,format=yuv420p\[vout\]$/);
    const listedOnly = buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'transcode', audioIndex: 1, encoder: 'libx264', subtitleTracks: [tracks[0]] } });
    assert.ok(!/overlay/.test(listedOnly.join(' ')), 'a listed burn-in track without streamIndex is not burned');
});

test('buildArgs hardware encoders keep resolution and use their quality setting', () => {
    const nv = buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'transcode', audioIndex: 1, encoder: 'h264_nvenc' } });
    assert.strictEqual(val(nv, '-cq'), '21');
    const va = buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'transcode', audioIndex: 1, encoder: 'h264_vaapi' } });
    assert.strictEqual(val(va, '-vaapi_device'), '/dev/dri/renderD128');
    assert.ok(va.indexOf('-vaapi_device') < va.indexOf('-i'));
    assert.strictEqual(val(va, '-filter_complex'), '[0:0]format=nv12,hwupload[vout]');
    assert.ok(!va.includes('-pix_fmt'));
    const qsv = buildArgs({ abs: 'x', probe: PROBE, plan: { mode: 'transcode', audioIndex: 1, encoder: 'h264_qsv' } });
    assert.strictEqual(val(qsv, '-global_quality'), '21');
});

// ---- Killing with an injected spawn (no ffmpeg needed) ----

function fakeChild(pid) {
    const c = new EventEmitter();
    c.pid = pid; c.exitCode = null; c.signalCode = null;
    c.stdout = new PassThrough(); c.stderr = new PassThrough();
    c.killed = [];
    c.kill = sig => { c.killed.push(sig); c.signalCode = sig || 'SIGTERM'; setImmediate(() => c.emit('close', null, c.signalCode)); return true; };
    return c;
}
function fakeRes() {
    const r = new Writable({ write(chunk, enc, cb) { cb(); } });
    r.headersSent = false;
    r.writeHead = (status, headers) => { r.status = status; r.headers = headers; r.headersSent = true; };
    return r;
}
const fakeFfmpeg = { find: async () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }) };
const PLAN = { mode: 'remux', audioIndex: 1, subtitleTracks: [] };

test('Windows: client disconnect runs taskkill /PID <pid> /T /F', async () => {
    const calls = [];
    const children = [];
    const spawnImpl = (cmd, args) => {
        calls.push([cmd, args]);
        if (cmd === 'taskkill') { const tk = new EventEmitter(); setImmediate(() => { children[0].exitCode = 1; children[0].emit('close', 1, null); }); return tk; }
        const c = fakeChild(4242); children.push(c); return c;
    };
    const s = createStreamer({ ffmpeg: fakeFfmpeg, spawnImpl, platform: 'win32' });
    const req = new EventEmitter();
    const res = fakeRes();
    const done = s.serve(req, res, { key: 'k', abs: 'x.mkv', probe: PROBE, plan: PLAN, startSec: 0 });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    assert.deepStrictEqual(s.active().map(a => [a.key, a.pid]), [['k', 4242]]);
    req.emit('aborted');
    await done;
    assert.deepStrictEqual(calls[1], ['taskkill', ['/PID', '4242', '/T', '/F']]);
    assert.deepStrictEqual(children[0].killed, [], 'no plain kill on Windows');
    assert.deepStrictEqual(s.active(), []);
});

test('Linux: res close sends SIGKILL; a new serve for the same key kills the old one first', async () => {
    const children = [];
    const spawnImpl = () => { const c = fakeChild(100 + children.length); children.push(c); return c; };
    const s = createStreamer({ ffmpeg: fakeFfmpeg, spawnImpl, platform: 'linux' });
    const res1 = fakeRes();
    const d1 = s.serve(new EventEmitter(), res1, { key: 'k', abs: 'x', probe: PROBE, plan: PLAN });
    await new Promise(r => setImmediate(r));
    children[0].stdout.write(Buffer.from('moov'));
    await new Promise(r => setImmediate(r));
    assert.strictEqual(res1.status, 200);
    assert.strictEqual(res1.headers['Content-Type'], 'video/mp4');
    assert.strictEqual(res1.headers['Cache-Control'], 'no-store');
    assert.ok(!('Content-Length' in res1.headers));
    const res2 = fakeRes();
    const d2 = s.serve(new EventEmitter(), res2, { key: 'k', abs: 'x', probe: PROBE, plan: PLAN });
    await d1;
    assert.deepStrictEqual(children[0].killed, ['SIGKILL']);
    await new Promise(r => setImmediate(r));
    assert.deepStrictEqual(s.active().map(a => a.pid), [101]);
    res2.destroy();
    await d2;
    assert.deepStrictEqual(children[1].killed, ['SIGKILL']);
    assert.deepStrictEqual(s.active(), []);
});

test('serve without ffmpeg throws no_ffmpeg before writing', async () => {
    const s = createStreamer({ ffmpeg: { find: async () => null } });
    const res = fakeRes();
    await assert.rejects(s.serve(new EventEmitter(), res, { key: 'k', abs: 'x', probe: PROBE, plan: PLAN }), e => e.code === 'no_ffmpeg');
    assert.strictEqual(res.headersSent, false);
});

// ---- Real ffmpeg ----

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(25); } return fn(); }
function ffprobeJson(file, args) { return JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...args, '-of', 'json', file]).toString()); }

test('real ffmpeg: remux, offsets, transcode, kill on disconnect, one stream per key', { skip: !findFfmpeg() && 'ffmpeg not found: install ffmpeg to run video tests' }, async t => {
    if (!ffmpegOrSkip(t)) return;
    const dir = tmpDir('video-stream');
    const ffmpeg = createFfmpeg();
    const streamer = createStreamer({ ffmpeg });
    const prober = createProber({ ffmpeg, cacheBase: path.join(dir, 'cache') });
    const clip = makeClip(dir, { seconds: 6, gop: 25 });
    // A long file so a stream is still running when the client goes away
    const long = path.join(dir, 'long.mkv');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-stream_loop', '49', '-i', clip, '-map', '0:v', '-map', '0:a', '-c', 'copy', long]);
    const probes = { clip: await prober.probe(clip, 'q1:clip'), long: await prober.probe(long, 'q1:long') };
    const files = { clip, long };
    const encoders = await ffmpeg.encoders();

    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        const name = u.searchParams.get('f');
        const mode = u.searchParams.get('mode');
        const plan = { mode, audioIndex: probes[name].audio[0].index, subtitleTracks: [], encoder: mode === 'transcode' ? 'libx264' : undefined };
        streamer.serve(req, res, { key: u.searchParams.get('key') || name, abs: files[name], probe: probes[name], plan, startSec: Number(u.searchParams.get('start') || 0) })
            .catch(err => { res.writeHead(500); res.end(String(err.message)); });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    t.after(async () => { streamer.killAll(); server.closeAllConnections(); await new Promise(r => server.close(r)); fs.rmSync(dir, { recursive: true, force: true }); });

    const download = (query, out) => new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/?${query}`, res => {
            const ws = fs.createWriteStream(out);
            res.pipe(ws);
            ws.on('finish', () => resolve(res));
        }).on('error', reject);
    });
    // Opens a stream, waits for the first bytes, then stops reading (the server side stays blocked)
    const open = query => new Promise((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${port}/?${query}`, res => {
            res.once('data', () => { res.pause(); resolve({ req, res }); });
        });
        req.on('error', () => {});
        setTimeout(() => reject(new Error('no data')), 10000).unref();
    });
    const frames = file => Number(ffprobeJson(file, ['-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_packets'])
        .streams[0].nb_read_packets);

    await t.test('remux from 0: fMP4, H.264 copy at 320x240, AAC audio', async () => {
        const out = path.join(dir, 'remux.mp4');
        const res = await download('f=clip&mode=remux', out);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.headers['content-type'], 'video/mp4');
        assert.strictEqual(res.headers['cache-control'], 'no-store');
        assert.strictEqual(res.headers['content-length'], undefined);
        const info = ffprobeJson(out, ['-show_streams', '-show_format']);
        assert.match(info.format.format_name, /mov,mp4/);
        const v = info.streams.find(s => s.codec_type === 'video');
        const a = info.streams.find(s => s.codec_type === 'audio');
        assert.strictEqual(v.codec_name, 'h264');
        assert.strictEqual(v.width, 320);
        assert.strictEqual(v.height, 240);
        assert.strictEqual(a.codec_name, 'aac');
        assert.ok(Math.abs(frames(out) - 150) <= 2, `about 6 s of frames, got ${frames(out)}`);
    });

    await t.test('startFor: keyframe in remux, exact in transcode', async () => {
        const base = { abs: clip, probe: probes.clip, startSec: 3.3 };
        // Times are relative to the file start, like ffmpeg's -ss; the clip's AC-3 priming makes that start -0.006 s
        const kf = await streamer.startFor({ ...base, plan: { mode: 'remux', audioIndex: 1 } });
        assert.ok(Math.abs(kf - 3) < 0.05, `keyframe at 3 s, got ${kf}`);
        assert.strictEqual(await streamer.startFor({ ...base, plan: { mode: 'transcode', audioIndex: 1 } }), 3.3);
        assert.strictEqual(await streamer.startFor({ ...base, startSec: 0, plan: { mode: 'remux' } }), 0);
        assert.ok(Math.abs(await streamer.startFor({ ...base, startSec: 1.99, plan: { mode: 'remux' } }) - 1) < 0.05);
    });

    await t.test('remux from the keyframe at 3 s lasts about 3 s and starts at 0', async () => {
        const start = await streamer.startFor({ abs: clip, probe: probes.clip, plan: { mode: 'remux' }, startSec: 3.3 });
        const out = path.join(dir, 'remux3.mp4');
        await download(`f=clip&mode=remux&start=${start}`, out);
        const n = frames(out);
        assert.ok(Math.abs(n - 75) <= 2, `about 75 frames (3 s), got ${n}`);
        const first = ffprobeJson(out, ['-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-read_intervals', '%+#1']).packets[0];
        assert.ok(Number(first.pts_time) < 0.1, `video starts near 0, got ${first.pts_time}`);
        assert.match(first.flags, /K/);
    });

    await t.test('transcode with libx264 keeps the source resolution', { skip: !encoders.includes('libx264') && 'no libx264' }, async () => {
        const out = path.join(dir, 'tx.mp4');
        await download('f=clip&mode=transcode&start=3.3', out);
        const info = ffprobeJson(out, ['-show_streams']);
        const v = info.streams.find(s => s.codec_type === 'video');
        assert.strictEqual(v.codec_name, 'h264');
        assert.strictEqual(v.width, 320);
        assert.strictEqual(v.height, 240);
        assert.strictEqual(v.pix_fmt, 'yuv420p');
        assert.ok(Math.abs(frames(out) - 67) <= 3, `about 2.7 s, got ${frames(out)}`);
    });

    await t.test('aborting the client request ends ffmpeg within 2 s', async () => {
        const { req } = await open('f=long&mode=remux&key=abort');
        const [entry] = streamer.active().filter(a => a.key === 'abort');
        assert.ok(entry && alive(entry.pid), 'ffmpeg running before the abort');
        req.destroy();
        assert.ok(await waitFor(() => !alive(entry.pid), 2000), 'ffmpeg ended within 2 s');
        assert.ok(await waitFor(() => !streamer.active().some(a => a.key === 'abort'), 500));
    });

    await t.test('a second serve for the same key kills the first', async () => {
        const first = await open('f=long&mode=remux&key=same');
        const pid1 = streamer.active().find(a => a.key === 'same').pid;
        const firstClosed = new Promise(r => { first.res.on('close', r); first.res.on('error', r); first.req.on('error', r); first.res.resume(); });
        const second = await open('f=long&mode=remux&key=same&start=1');
        assert.ok(!alive(pid1), 'first ffmpeg is gone');
        await firstClosed;
        const now = streamer.active().filter(a => a.key === 'same');
        assert.strictEqual(now.length, 1);
        assert.notStrictEqual(now[0].pid, pid1);
        second.req.destroy();
        assert.ok(await waitFor(() => !alive(now[0].pid), 2000));
    });
});
