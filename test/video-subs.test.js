const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { createFfmpeg } = require('../ui/lib/video/ffmpeg');
const { createProber } = require('../ui/lib/video/probe');
const { createSubs, shiftVtt } = require('../ui/lib/video/subs');
const { ffmpegOrSkip, tmpDir, makeClip } = require('./video-fixtures');
const fs = require('fs');

const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nOne\n\n00:00:03.000 --> 00:00:04.000 align:start\nTwo\n';

test('shiftVtt adds seconds, keeps header and settings', () => {
    const out = shiftVtt(VTT, 10);
    assert.match(out, /^WEBVTT/);
    assert.match(out, /00:00:11\.000 --> 00:00:12\.500/);
    assert.match(out, /00:00:13\.000 --> 00:00:14\.000 align:start/);
});

test('shiftVtt negative: drops cues that end before 0, clamps starts', () => {
    const out = shiftVtt(VTT, -2);
    assert.ok(!out.includes('One') || /00:00:00\.000 --> 00:00:00\.500\nOne/.test(out));
    assert.match(out, /00:00:00\.000 --> 00:00:00\.500\nOne/);
    assert.match(out, /00:00:01\.000 --> 00:00:02\.000 align:start\nTwo/);
    const dropped = shiftVtt(VTT, -3);
    assert.ok(!dropped.includes('One'));
    assert.match(dropped, /Two/);
});

test('shiftVtt with 0 returns the text unchanged', () => assert.strictEqual(shiftVtt(VTT, 0), VTT));

test('extract an embedded SRT track and a sidecar to WebVTT', async t => {
    if (!ffmpegOrSkip(t)) return;
    const dir = tmpDir('subs');
    const clip = makeClip(dir, {});
    fs.writeFileSync(path.join(dir, 'clip.fr.srt'), '1\n00:00:00,000 --> 00:00:01,000\nBonjour\n');
    const ff = createFfmpeg({});
    const cacheBase = path.join(dir, 'cache');
    const probe = await createProber({ ffmpeg: ff, cacheBase }).probe(clip, 'q1:s');
    const subs = createSubs({ ffmpeg: ff, cacheBase });
    const emb = await subs.vttFor({ abs: clip, probe, contentKey: 'q1:s', n: 0 });
    assert.match(emb, /^WEBVTT/);
    assert.match(emb, /Hello clip/);
    const side = await subs.vttFor({ abs: clip, probe, contentKey: 'q1:s', n: 1 });
    assert.match(side, /Bonjour/);
    assert.strictEqual(await subs.vttFor({ abs: clip, probe, contentKey: 'q1:s', n: 5 }), null);
});
