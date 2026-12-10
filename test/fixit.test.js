const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixit, ffmpegCheck, encoderCheck, decodeCheck, hdrCheck } = require('../ui/lib/fixit');

test('list keeps order, turns a throw into unknown and a slow check into unknown', async () => {
    const f = createFixit({ timeoutMs: 40, checks: [
        { id: 'a', title: 'A', run: async () => ({ status: 'ok', message: 'fine' }) },
        { id: 'b', title: 'B', run: async () => { throw new Error('boom'); } },
        { id: 'c', title: 'C', run: () => new Promise(() => {}) }
    ] });
    const r = await f.list();
    assert.deepEqual(r.map(x => [x.id, x.status]), [['a', 'ok'], ['b', 'unknown'], ['c', 'unknown']]);
    assert.match(r[1].message, /boom/);
    assert.match(r[2].message, /too long/);
});

test('ffmpeg check: ok, missing with a Windows fix, missing on Linux with the hint', () => {
    assert.equal(ffmpegCheck({ found: true, version: '6.1.1', source: 'path', platform: 'linux' }).status, 'ok');
    const win = ffmpegCheck({ found: false, platform: 'win32' });
    assert.equal(win.status, 'fail');
    assert.equal(win.fix.action, '/api/video/ffmpeg/install');
    const lin = ffmpegCheck({ found: false, platform: 'linux', hint: 'sudo apt install ffmpeg' });
    assert.equal(lin.fix, undefined);
    assert.match(lin.message, /apt install/);
    assert.equal(ffmpegCheck({ found: true, version: '3.4', source: 'path', platform: 'linux' }).status, 'warn');
});

test('encoder check', () => {
    assert.equal(encoderCheck({ found: false }).status, 'unknown');
    assert.match(encoderCheck({ found: true, encoders: ['h264_nvenc', 'libx264'] }).message, /h264_nvenc/);
    assert.equal(encoderCheck({ found: true, encoders: ['libx264'] }).status, 'warn');
    assert.equal(encoderCheck({ found: true, encoders: [] }).status, 'fail');
});

test('decode check', () => {
    assert.equal(decodeCheck({}).status, 'unknown');
    assert.equal(decodeCheck({ caps: { video: { h264: true, hevc: false } } }).status, 'warn');
    assert.equal(decodeCheck({ caps: { video: { h264: true, hevc: true } } }).status, 'ok');
});

test('hdr check', () => {
    assert.equal(hdrCheck({ found: false }).status, 'unknown');
    assert.equal(hdrCheck({ found: true, filters: new Set(['zscale', 'tonemap']) }).status, 'ok');
    assert.equal(hdrCheck({ found: true, filters: new Set(['scale']) }).status, 'warn');
});
