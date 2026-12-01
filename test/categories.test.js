const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCategories } = require('../ui/lib/categories');
const manifest = require('../emulators.json');

test('categories: current manifest', () => {
    const c = buildCategories(manifest);
    assert.deepEqual(c.map(x => x.id), ['everything', 'favorites', 'recent', 'continue', 'wii', 'gamecube', 'switch', 'movies', 'series']);
    assert.deepEqual(c.map(x => x.name), ['Everything', 'Favorites', 'Recently played', 'Continue watching', 'Wii', 'GameCube', 'Switch', 'Movies', 'Series']);
    assert.deepEqual(c.map(x => x.order), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(c.filter(x => x.alwaysShow).map(x => x.id), ['everything']);
    assert.equal(c.find(x => x.id === 'wii').emulator, 'dolphin');
    assert.equal(c.find(x => x.id === 'switch').type, 'emulator');
});

test('categories: a third emulator appears with no code change; missing names are capitalised', () => {
    const m = { emulators: [...manifest.emulators, { id: 'x', folders: ['n64', 'snes'], categories: [{ folder: 'n64', name: 'N64' }] }] };
    const c = buildCategories(m);
    assert.deepEqual(c.map(x => x.id), ['everything', 'favorites', 'recent', 'continue', 'wii', 'gamecube', 'switch', 'n64', 'snes', 'movies', 'series']);
    assert.equal(c.find(x => x.id === 'n64').name, 'N64');
    assert.equal(c.find(x => x.id === 'snes').name, 'Snes');
});
