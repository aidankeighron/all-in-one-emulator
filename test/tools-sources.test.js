const test = require('node:test');
const assert = require('node:assert/strict');
const manifest = require('../emulators.json');
const { buildCategories } = require('../ui/lib/categories');
const roms = require('../ui/lib/roms');

test('tools.ffmpeg has Windows sources with usable patterns and a Linux hint', () => {
    const t = manifest.tools.ffmpeg;
    assert.ok(t.windows.release.length > 0);
    for (const s of t.windows.release) { assert.ok(s.api || s.query); assert.doesNotThrow(() => new RegExp(s.asset)); }
    assert.match(t.linux.hint, /apt|dnf/);
});

test('the tools key does not change categories or the folder map', () => {
    const { tools, ...rest } = manifest;
    assert.deepEqual(buildCategories(manifest), buildCategories(rest));
    assert.ok(manifest.emulators.length >= 2);
    assert.doesNotThrow(() => roms.folderMap(manifest));
});
