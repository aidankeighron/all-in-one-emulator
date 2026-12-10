const test = require('node:test');
const assert = require('node:assert');
const { planPlayback } = require('../ui/lib/video/plan');

const caps = (over = {}) => ({ video: { h264: true, vp9: true, av1: true, hevc: false }, audio: { aac: true, opus: true, mp3: true, flac: true, vorbis: true, ac3: false, eac3: false, dts: false, truehd: false }, containers: { mp4: true, webm: true, mkv: false, ...(over.containers || {}) }, ...(over.top || {}) });
const probe = (o = {}) => ({
    schemaVersion: 1, contentKey: 'q1:x', container: 'mp4', formatName: 'mov,mp4', durationSec: 100,
    video: [{ index: 0, codec: 'h264', width: 1920, height: 1080, hdr: false, bitDepth: 8 }],
    audio: [{ index: 1, codec: 'aac', channels: 2, default: true }], subs: [], sidecarSubs: [], ...o
});

test('MP4 H.264/AAC is direct', () => {
    const p = planPlayback(probe(), caps(), { encoders: ['libx264'] });
    assert.strictEqual(p.mode, 'direct');
    assert.strictEqual(p.url, 'file');
    assert.strictEqual(p.seekable, 'native');
});

test('MKV H.264/AC-3 is remux', () => {
    const p = planPlayback(probe({ container: 'mkv', audio: [{ index: 1, codec: 'ac3', channels: 6, default: true }] }), caps(), {});
    assert.strictEqual(p.mode, 'remux');
    assert.strictEqual(p.url, 'stream');
    assert.strictEqual(p.seekable, 'restart');
});

test('MKV H.264/AAC: direct when mkv is supported, else remux', () => {
    const pr = probe({ container: 'mkv' });
    assert.strictEqual(planPlayback(pr, caps({ containers: { mkv: true } }), {}).mode, 'direct');
    assert.strictEqual(planPlayback(pr, caps(), {}).mode, 'remux');
});

test('HEVC: direct with caps, transcode without', () => {
    const pr = probe({ container: 'mkv', video: [{ index: 0, codec: 'hevc', width: 3840, height: 2160, hdr: false, bitDepth: 8 }] });
    const yes = caps({ containers: { mkv: true }, top: { video: { hevc: true, h264: true } } });
    assert.strictEqual(planPlayback(pr, yes, {}).mode, 'direct');
    const withAc3 = probe({ ...pr, audio: [{ index: 1, codec: 'ac3', channels: 6, default: true }] });
    assert.strictEqual(planPlayback(withAc3, yes, {}).mode, 'remux');
    assert.strictEqual(planPlayback(pr, caps(), { encoders: ['libx264'] }).mode, 'transcode');
});

test('MPEG-2 and 10-bit H.264 are transcoded', () => {
    const mpeg2 = probe({ video: [{ index: 0, codec: 'mpeg2video', width: 720, height: 480, hdr: false }] });
    assert.strictEqual(planPlayback(mpeg2, caps(), { encoders: ['libx264'] }).mode, 'transcode');
    const ten = probe({ video: [{ index: 0, codec: 'h264', width: 1920, height: 1080, hdr: false, bitDepth: 10 }] });
    assert.strictEqual(planPlayback(ten, caps(), { encoders: ['libx264'] }).mode, 'transcode');
});

test('PGS: listed as burn-in, not selected; chosen with burn-in -> transcode', () => {
    const pr = probe({ subs: [{ index: 2, codec: 'hdmv_pgs_subtitle', text: false, forced: false }] });
    const none = planPlayback(pr, caps(), { encoders: ['libx264'] });
    assert.strictEqual(none.mode, 'direct');
    assert.strictEqual(none.subtitleTracks[0].burnIn, true);
    const burn = planPlayback(pr, caps(), { subtitle: 0, burnIn: true, encoders: ['libx264'] });
    assert.strictEqual(burn.mode, 'transcode');
    assert.strictEqual(burn.burnIndex, 2);
});

test('text subs: embedded then sidecars get n = 0..k', () => {
    const pr = probe({ subs: [{ index: 2, codec: 'subrip', text: true, language: 'eng', forced: false }], sidecarSubs: [{ file: '/a.srt', language: 'fr' }] });
    const p = planPlayback(pr, caps(), {});
    assert.deepStrictEqual(p.subtitleTracks.map(t => t.n), [0, 1]);
    assert.strictEqual(p.subtitleTracks[0].label, 'English');
    assert.strictEqual(p.subtitleTracks[1].label, 'French');
    assert.strictEqual(p.subtitleTracks[1].url, 'subs/1.vtt');
});

test('downgrade raises the mode', () => {
    assert.strictEqual(planPlayback(probe(), caps(), { downgrade: 'remux' }).mode, 'remux');
    assert.strictEqual(planPlayback(probe(), caps(), { downgrade: 'transcode', encoders: ['libx264'] }).mode, 'transcode');
    // never lowers
    const mpeg2 = probe({ video: [{ index: 0, codec: 'mpeg2video', width: 720, height: 480 }] });
    assert.strictEqual(planPlayback(mpeg2, caps(), { downgrade: 'remux', encoders: ['libx264'] }).mode, 'transcode');
});

test('transcode without encoders is unavailable', () => {
    const pr = probe({ video: [{ index: 0, codec: 'mpeg2video', width: 720, height: 480 }] });
    const p = planPlayback(pr, caps(), { encoders: [] });
    assert.strictEqual(p.mode, 'unavailable');
    assert.match(p.reason, /No H\.264 encoder/);
});

test('4K with software encoder warns; HDR picks a tone-map chain or warns', () => {
    const pr = probe({ video: [{ index: 0, codec: 'hevc', width: 3840, height: 2160, hdr: true, bitDepth: 10 }] });
    const soft = planPlayback(pr, caps(), { encoders: ['libx264'], filters: ['zscale', 'tonemap'] });
    assert.ok(soft.warnings.some(w => /4K/.test(w)));
    assert.strictEqual(soft.toneMap, 'zscale');
    assert.strictEqual(planPlayback(pr, caps(), { encoders: ['h264_nvenc'], filters: ['libplacebo', 'zscale', 'tonemap'] }).toneMap, 'libplacebo');
    const plain = planPlayback(pr, caps(), { encoders: ['h264_nvenc'], filters: [] });
    assert.ok(plain.warnings.some(w => /washed out/.test(w)));
});

test('no probe: mkv unavailable, mp4 direct', () => {
    assert.strictEqual(planPlayback(null, caps(), { ext: 'mkv' }).mode, 'unavailable');
    assert.strictEqual(planPlayback(null, caps(), { ext: '.mp4' }).mode, 'direct');
});

test('chosen audio index is honoured and listed', () => {
    const pr = probe({ audio: [{ index: 1, codec: 'aac', channels: 2, default: true, language: 'eng' }, { index: 2, codec: 'aac', channels: 2, language: 'fra' }] });
    const p = planPlayback(pr, caps(), { audioIndex: 2 });
    assert.strictEqual(p.audioIndex, 2);
    assert.strictEqual(p.audioTracks.length, 2);
});
