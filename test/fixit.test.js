const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../ui/lib/fixit');
const { createFixit, ffmpegCheck, encoderCheck, decodeCheck, hdrCheck } = F;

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

test('netd check: one case per row', () => {
    assert.equal(F.netdCheck({ state: 'running', version: '0.1', hasIdentity: true }).status, 'ok');
    assert.equal(F.netdCheck({ state: 'restarting', hasIdentity: true }).status, 'warn');
    assert.equal(F.netdCheck({ state: 'unavailable' }).status, 'fail');
    assert.match(F.netdCheck({ state: 'unavailable' }).message, /reinstall/);
    assert.equal(F.netdCheck({ state: 'running', locked: true }).status, 'fail');
    assert.equal(F.netdCheck({ state: 'stopped', hasIdentity: false }).status, 'unknown');
});

test('secrets check', () => {
    assert.equal(F.secretsCheck({ hasIdentity: false }).status, 'unknown');
    assert.equal(F.secretsCheck({ hasIdentity: true, wrapBackend: 'gnome_libsecret' }).status, 'ok');
    const plain = F.secretsCheck({ hasIdentity: true, wrapBackend: 'basic_text' });
    assert.equal(plain.status, 'warn');
    assert.match(plain.message, /unencrypted/);
    const bad = F.secretsCheck({ hasIdentity: true, modeOk: false });
    assert.equal(bad.status, 'fail');
    assert.equal(bad.fix.action, '/api/devices/fix-perms');
});

test('relay check', () => {
    assert.equal(F.relayCheck({ hasIdentity: false }).status, 'unknown');
    assert.equal(F.relayCheck({ hasIdentity: true, relays: 'off', manualAddrs: 1 }).status, 'ok');
    assert.equal(F.relayCheck({ hasIdentity: true, relays: 'off', manualAddrs: 0 }).status, 'warn');
    assert.equal(F.relayCheck({ hasIdentity: true, relays: 'default', peers: [{ online: true, path: 'relay', rttMs: 2000 }] }).status, 'warn');
    assert.equal(F.relayCheck({ hasIdentity: true, relays: 'default', peers: [] }).status, 'ok');
});

test('peers check', () => {
    assert.equal(F.peersCheck({ hasIdentity: true, peers: [] }).status, 'unknown');
    assert.match(F.peersCheck({ hasIdentity: true, peers: [{ online: true, name: 'Laptop', path: 'direct' }] }).message, /Laptop: direct/);
    assert.equal(F.peersCheck({ hasIdentity: true, sameLan: true, peers: [{ online: true, name: 'L', path: 'relay' }] }).status, 'warn');
    assert.equal(F.peersCheck({ hasIdentity: false }).status, 'unknown');
});

test('clock check', () => {
    assert.equal(F.clockCheck({ hasIdentity: true, skewMs: 5000 }).status, 'ok');
    assert.equal(F.clockCheck({ hasIdentity: true, skewMs: 10 * 60000 }).status, 'warn');
    assert.equal(F.clockCheck({ hasIdentity: true, refused: true }).status, 'fail');
    assert.equal(F.clockCheck({ hasIdentity: true }).status, 'unknown');
});

test('keys and firmware checks never carry a path or a key', () => {
    const none = { prodKeys: { present: false }, firmware: { present: false } };
    assert.equal(F.keysCheck({ status: none }).status, 'fail');
    assert.equal(F.keysCheck({ status: none }).fix.label, 'Add keys');
    assert.equal(F.keysCheck({ status: { prodKeys: { present: true, check: { ok: false } } } }).status, 'fail');
    assert.equal(F.keysCheck({ status: { prodKeys: { present: true, where: 'home-switch', check: { ok: true } } } }).status, 'warn');
    assert.equal(F.keysCheck({ status: { prodKeys: { present: true, where: 'data-root', check: { ok: true } } } }).status, 'ok');
    assert.equal(F.firmwareCheck({ status: none }).fix.label, 'Install firmware');
    assert.equal(F.firmwareCheck({ status: { firmware: { present: true } } }).status, 'warn');
    const ok = F.firmwareCheck({ status: { firmware: { present: true, version: '18.1.0' } } });
    assert.equal(ok.status, 'ok');
    assert.match(ok.message, /18\.1\.0/);
});

test('clock check: no data is unknown, not ok', () => {
    assert.equal(F.clockCheck({ hasIdentity: true, skewMs: null }).status, 'unknown');
});
