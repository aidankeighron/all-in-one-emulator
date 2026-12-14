const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../ui/assets/playerlogic');

test('formatTime', () => {
    assert.equal(P.formatTime(0), '0:00');
    assert.equal(P.formatTime(83.9), '1:23');
    assert.equal(P.formatTime(3725), '1:02:05');
    assert.equal(P.formatTime(-4), '0:00');
    assert.equal(P.formatTime(NaN), '0:00');
});

test('absoluteTime adds the stream offset only in restart modes', () => {
    assert.equal(P.absoluteTime({ seekable: 'restart' }, 120, 5), 125);
    assert.equal(P.absoluteTime({ seekable: 'native' }, 120, 5), 5);
});

test('seek clamps to the file', () => {
    assert.equal(P.seekTarget(100, -200, 1000), 0);
    assert.equal(P.seekTarget(990, 60, 1000), 999);
    assert.equal(P.seekTarget(10, 10, 0), 20);
});

test('trigger seeks once per pull with a release gap', () => {
    let r = P.triggerSeek({ lt: false, rt: false }, 0, 0.7);
    assert.equal(r.step, 1);
    r = P.triggerSeek(r.state, 0, 0.9);
    assert.equal(r.step, 0);
    r = P.triggerSeek(r.state, 0, 0.3);    // between 0.25 and 0.5: still held
    assert.equal(r.step, 0);
    r = P.triggerSeek(r.state, 0, 0.1);
    r = P.triggerSeek(r.state, 0.8, 0.1);
    assert.equal(r.step, -1);
    r = P.triggerSeek({ lt: false, rt: false }, 0, 0.5);   // half a pull is enough
    assert.equal(r.step, 1);
    assert.equal(P.triggerSeek({ lt: false, rt: false }, 0, 0.45).step, 0);
});
