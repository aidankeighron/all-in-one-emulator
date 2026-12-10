const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { createFfmpeg } = require('../ui/lib/video/ffmpeg');
const { ffmpegOrSkip } = require('./video-fixtures');

// Fake exec: answers -version, -encoders and test encodes
function fakeExec({ encoders = ' V..... libx264  x\n V..... h264_nvenc  y\n', failEnc = [] } = {}) {
    const calls = [];
    const fn = (file, args, opts, cb) => {
        calls.push([file, ...args]);
        if (args.includes('-version')) return cb(null, 'ffmpeg version 6.1.1 Copyright', '');
        if (args.includes('-encoders')) return cb(null, encoders, '');
        if (args.includes('-filters')) return cb(null, ' ... zscale V->V x\n T.. tonemap V->V y\n', '');
        const enc = args[args.indexOf('-c:v') + 1];
        if (failEnc.includes(enc)) return cb(new Error('no device'), '', '');
        cb(null, '', '');
    };
    fn.calls = calls;
    return fn;
}

test('find: override folder beats tools, PATH and known folders', async () => {
    const present = new Set(['/o/ffmpeg', '/o/ffprobe', '/t/bin/ffmpeg', '/t/bin/ffprobe', '/p/ffmpeg', '/p/ffprobe']);
    const f = createFfmpeg({ platform: 'linux', env: { PATH: '/p' }, toolsDir: '/t', getOverrideDir: () => '/o', execFileImpl: fakeExec(), existsImpl: x => present.has(x), readdirImpl: () => [] });
    const r = await f.find();
    assert.strictEqual(r.source, 'config');
    assert.strictEqual(r.ffmpeg, '/o/ffmpeg');
    assert.strictEqual(r.version, '6.1.1');
});

test('find: tools, then PATH, then known folders', async () => {
    const mk = present => createFfmpeg({ platform: 'linux', env: { PATH: '/p' }, toolsDir: '/t', execFileImpl: fakeExec(), existsImpl: x => present.includes(x), readdirImpl: () => [] });
    assert.strictEqual((await mk(['/t/bin/ffmpeg', '/t/bin/ffprobe', '/p/ffmpeg', '/p/ffprobe']).find()).source, 'tools');
    assert.strictEqual((await mk(['/p/ffmpeg', '/p/ffprobe', '/usr/bin/ffmpeg', '/usr/bin/ffprobe']).find()).source, 'path');
    assert.strictEqual((await mk(['/usr/bin/ffmpeg', '/usr/bin/ffprobe']).find()).source, 'known');
    assert.strictEqual(await mk([]).find(), null);
});

test('find: tools folder unpacked one level down is found', async () => {
    const f = createFfmpeg({
        platform: 'linux', env: { PATH: '' }, toolsDir: '/t', execFileImpl: fakeExec(),
        existsImpl: x => x === '/t/ffmpeg-n7/bin/ffmpeg' || x === '/t/ffmpeg-n7/bin/ffprobe',
        readdirImpl: d => (d === '/t' ? [{ name: 'ffmpeg-n7', isDirectory: () => true }] : [])
    });
    assert.strictEqual((await f.find()).ffmpeg, '/t/ffmpeg-n7/bin/ffmpeg');
});

test('find: .exe on win32, and a missing ffprobe disqualifies a folder', async () => {
    const present = new Set(['C:\\a\\ffmpeg.exe', 'C:\\b\\ffmpeg.exe', 'C:\\b\\ffprobe.exe']);
    const f = createFfmpeg({ platform: 'win32', env: { PATH: 'C:\\a;C:\\b' }, execFileImpl: fakeExec(), existsImpl: x => present.has(x), readdirImpl: () => [] });
    const r = await f.find();
    assert.strictEqual(r.ffmpeg, path.win32.join('C:\\b', 'ffmpeg.exe'));
});

test('find: a binary that does not answer is skipped', async () => {
    const bad = (file, args, opts, cb) => cb(new Error('boom'), '', '');
    const f = createFfmpeg({ platform: 'linux', env: { PATH: '/p' }, execFileImpl: bad, existsImpl: () => true, readdirImpl: () => [] });
    assert.strictEqual(await f.find(), null);
});

test('encoders: only those listed and passing the test encode, in preference order', async () => {
    const exec = fakeExec({ encoders: ' V..... libx264  x\n V..... h264_nvenc  y\n V..... h264_amf z\n', failEnc: ['h264_nvenc'] });
    const f = createFfmpeg({ platform: 'linux', env: { PATH: '/p' }, execFileImpl: exec, existsImpl: () => true, readdirImpl: () => [] });
    assert.deepStrictEqual(await f.encoders(), ['libx264']); // nvenc fails, amf is Windows only
    const n = exec.calls.length;
    await f.encoders();
    assert.strictEqual(exec.calls.length, n, 'cached');
});

test('filters: names are parsed', async () => {
    const f = createFfmpeg({ platform: 'linux', env: { PATH: '/p' }, execFileImpl: fakeExec(), existsImpl: () => true, readdirImpl: () => [] });
    const set = await f.filters();
    assert.ok(set.has('zscale') && set.has('tonemap'));
});

test('real ffmpeg: find and encoders (skipped without ffmpeg)', async t => {
    if (!ffmpegOrSkip(t)) return;
    const f = createFfmpeg({});
    const r = await f.find();
    assert.ok(r && r.version);
    assert.ok(Array.isArray(await f.encoders()));
});
