const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../ui/assets/settingsui');

test('settingsui: focus skips heads, notes, infos and stops at the ends', () => {
    const rows = [{ k: 'note' }, { k: 'toggle' }, { k: 'head' }, { k: 'info' }, { k: 'link' }, { k: 'btns' }];
    assert.equal(S.nextFocus(rows, -1, 1), 1);
    assert.equal(S.nextFocus(rows, 1, 1), 4);
    assert.equal(S.nextFocus(rows, 4, 1), 5);
    assert.equal(S.nextFocus(rows, 5, 1), 5);
    assert.equal(S.nextFocus(rows, 1, -1), 1);
    assert.equal(S.nextFocus([{ k: 'note' }], 0, 1), -1);
});

test('settingsui: sliders step along their grid and clamp', () => {
    const vol = v => ({ v, min: 0, max: 1, step: 0.25 });
    assert.equal(S.stepSlider(vol(0.5), 1), 0.75);
    assert.equal(S.stepSlider(vol(0.7), 1), 0.75);
    assert.equal(S.stepSlider(vol(0.7), -1), 0.5);
    assert.equal(S.stepSlider(vol(1), 1), 1);
    assert.equal(S.stepSlider(vol(0), -1), 0);
    const hold = v => ({ v, min: 0, max: 2, step: 0.5 });
    assert.equal(S.stepSlider(hold(1.5), 1), 2);
    assert.equal(S.sliderFromFraction(hold(0), 0.74), 1.5);
    assert.equal(S.sliderFromFraction(vol(0), 2), 1);
});

test('settingsui: choices wrap; the worst check wins', () => {
    assert.equal(S.stepChoice({ i: 2, opts: ['a', 'b', 'c'] }, 1), 0);
    assert.equal(S.stepChoice({ i: 0, opts: ['a', 'b', 'c'] }, -1), 2);
    assert.equal(S.worst([{ status: 'ok' }, { status: 'warn' }, { status: 'unknown' }]), 'warn');
    assert.equal(S.worst([{ status: 'ok' }, { status: 'fail' }]), 'fail');
    assert.equal(S.worst([{ status: 'ok' }]), 'ok');
    assert.equal(S.worst([]), null);
});
