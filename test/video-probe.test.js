const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createFfmpeg } = require('../ui/lib/video/ffmpeg');
const { createProber, normalise } = require('../ui/lib/video/probe');
const { cacheDirFor } = require('../ui/lib/video/cache');
const { ffmpegOrSkip, tmpDir, makeClip } = require('./video-fixtures');

test('cacheDirFor makes a Windows-safe folder name', () => {
    const d = cacheDirFor('/base', 'q1:abcdef');
    assert.strictEqual(path.basename(d), 'q1-abcdef');
});

test('normalise: container, hdr, bit depth', () => {
    const r = normalise({
        format: { format_name: 'matroska,webm', duration: '10.5' },
        streams: [
            { index: 0, codec_type: 'video', codec_name: 'hevc', pix_fmt: 'yuv420p10le', width: 3840, height: 2160, color_transfer: 'smpte2084', disposition: {} },
            { index: 1, codec_type: 'audio', codec_name: 'truehd', channels: 8, disposition: { default: 1 }, tags: { language: 'eng' } },
            { index: 2, codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle', disposition: { forced: 1 } }
        ]
    }, 'q1:x');
    assert.strictEqual(r.container, 'mkv');
    assert.strictEqual(r.video[0].hdr, true);
    assert.strictEqual(r.video[0].bitDepth, 10);
    assert.strictEqual(r.audio[0].default, true);
    assert.strictEqual(r.subs[0].text, false);
    assert.strictEqual(r.durationSec, 10.5);
});

test('normalise: matroska with only VP9 and Opus is webm', () => {
    const r = normalise({ format: { format_name: 'matroska,webm' }, streams: [{ index: 0, codec_type: 'video', codec_name: 'vp9' }, { index: 1, codec_type: 'audio', codec_name: 'opus' }] }, 'k');
    assert.strictEqual(r.container, 'webm');
});

test('probe a generated MKV (H.264, AC-3, SRT) and use the cache the second time', async t => {
    if (!ffmpegOrSkip(t)) return;
    const dir = tmpDir('probe');
    const clip = makeClip(dir, {});
    fs.writeFileSync(path.join(dir, 'clip.en.srt'), '1\n00:00:00,000 --> 00:00:01,000\nHi\n');
    const cacheBase = path.join(dir, 'cache');
    const ff = createFfmpeg({});
    const prober = createProber({ ffmpeg: ff, cacheBase });
    const r = await prober.probe(clip, 'q1:abc');
    assert.strictEqual(r.container, 'mkv');
    assert.strictEqual(r.video[0].codec, 'h264');
    assert.strictEqual(r.audio[0].codec, 'ac3');
    assert.ok(r.audio[0].channels >= 1);
    assert.strictEqual(r.subs.length, 1);
    assert.strictEqual(r.subs[0].text, true);
    assert.ok(Math.abs(r.durationSec - 2) < 0.5);
    assert.ok(r.sidecarSubs.some(s => s.language === 'en'));
    let called = 0;
    const spy = createProber({ ffmpeg: ff, cacheBase, execFileImpl: () => { called++; } });
    const again = await spy.probe(clip, 'q1:abc');
    assert.strictEqual(called, 0);
    assert.strictEqual(again.video[0].codec, 'h264');
});

test('probe without ffmpeg throws no_ffmpeg', async () => {
    const prober = createProber({ ffmpeg: { find: async () => null }, cacheBase: path.join(tmpDir('p'), 'c') });
    await assert.rejects(() => prober.probe('/nope.mkv', 'q1:zz'), e => e.code === 'no_ffmpeg');
});
