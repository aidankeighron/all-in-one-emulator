const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCategories } = require('../ui/lib/categories');
const manifest = require('../emulators.json');

test('categories: only Games, Movies and Series, whatever emulators exist', () => {
    const c = buildCategories(manifest);
    assert.deepEqual(c.map(x => x.id), ['games', 'movies', 'series']);
    assert.deepEqual(c.map(x => x.name), ['Games', 'Movies', 'Series']);
    assert.deepEqual(c.map(x => x.order), [0, 1, 2]);
    assert.deepEqual(c.filter(x => x.alwaysShow).map(x => x.id), ['games']);
    const m = { emulators: [...manifest.emulators, { id: 'x', folders: ['n64'] }] };
    assert.deepEqual(buildCategories(m).map(x => x.id), ['games', 'movies', 'series']);
});
