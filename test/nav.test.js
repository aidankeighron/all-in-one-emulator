const test = require('node:test');
const assert = require('node:assert/strict');
const Nav = require('../ui/assets/nav');
const { buildCategories } = require('../ui/lib/categories');

const cats = buildCategories(require('../emulators.json'));
const g = (title, categoryId, extra = {}) => ({ title, categoryId, console: categoryId, path: `${categoryId}/${title}.iso`, status: 'none', favorite: false, backlog: false, lastPlayed: 0, ...extra });
const star = { status: 'star', favorite: true };
const sq = { status: 'backlog', backlog: true };
const items = [
    g('Zeta', 'wii'), g('Alpha', 'wii'), g('Star Wii', 'wii', star), g('Square', 'gamecube', sq),
    g('Played', 'switch', { lastPlayed: 500 }), g('Played Later', 'wii', { lastPlayed: 900 }),
    g('Remote Wii', 'wii', { remote: true }), g('Star Switch', 'switch', { ...star, lastPlayed: 100 })
];

test('nav: everything is star, square, rest, then remote; last played then title inside a tier', () => {
    assert.deepEqual(Nav.itemsIn('everything', cats, items).map(x => x.title),
        ['Star Switch', 'Star Wii', 'Square', 'Played Later', 'Played', 'Alpha', 'Zeta', 'Remote Wii']);
});

test('nav: favorites, recent and emulator categories', () => {
    assert.deepEqual(Nav.itemsIn('favorites', cats, items).map(x => x.title), ['Star Switch', 'Star Wii']);
    assert.deepEqual(Nav.itemsIn('recent', cats, items).map(x => x.title), ['Played Later', 'Played', 'Star Switch']);
    assert.ok(Nav.itemsIn('recent', cats, [...items, g('R', 'wii', { remote: true, lastPlayed: 9999 })]).every(x => !x.remote));
    const wii = Nav.itemsIn('wii', cats, items).map(x => x.title);
    assert.ok(wii.every(t => items.find(i => i.title === t).categoryId === 'wii'));
    assert.equal(wii[wii.length - 1], 'Remote Wii');
    assert.deepEqual(Nav.itemsIn('movies', cats, items), []);
});

test('nav: visibleCategories hides empty ones but keeps Everything', () => {
    assert.deepEqual(Nav.visibleCategories(cats, items).map(c => c.id), ['everything', 'favorites', 'recent', 'wii', 'gamecube', 'switch']);
    assert.deepEqual(Nav.visibleCategories(cats, []).map(c => c.id), ['everything']);
});

test('nav: stepCategory wraps both ways, unknown current goes to the first', () => {
    const v = Nav.visibleCategories(cats, items);
    assert.equal(Nav.stepCategory(v, 'everything', 1), 'favorites');
    assert.equal(Nav.stepCategory(v, 'switch', 1), 'everything');
    assert.equal(Nav.stepCategory(v, 'everything', -1), 'switch');
    assert.equal(Nav.stepCategory(v, 'movies', 1), 'everything');
    const seen = []; let id = 'everything';
    for (let i = 0; i < v.length; i++) { id = Nav.stepCategory(v, id, 1); seen.push(id); }
    assert.equal(new Set(seen).size, v.length);
});

test('nav: pagesFor puts remote games on their own pages', () => {
    const local = Array.from({ length: 13 }, (_, i) => g(`L${i}`, 'wii'));
    const remote = Array.from({ length: 2 }, (_, i) => g(`R${i}`, 'wii', { remote: true }));
    assert.deepEqual(Nav.pagesFor([...local, ...remote], 12).map(p => p.length), [12, 1, 2]);
    assert.deepEqual(Nav.pagesFor([], 12), []);
});

test('nav: triggerEdges uses 0.6 / 0.3 hysteresis', () => {
    let s = { lt: false, rt: false };
    let e = Nav.triggerEdges(s, { lt: 0, rt: 0.7 });
    assert.deepEqual([e.rt, e.rtPress, e.lt, e.ltPress], [true, true, false, false]);
    e = Nav.triggerEdges(e, { lt: 0, rt: 0.5 });
    assert.deepEqual([e.rt, e.rtPress], [true, false]);
    e = Nav.triggerEdges(e, { lt: 0, rt: 0.2 });
    assert.equal(e.rt, false);
    e = Nav.triggerEdges(e, { lt: 0.65, rt: 0.8 });
    assert.deepEqual([e.rtPress, e.ltPress], [true, true]);
    assert.equal(Nav.triggerEdges({ lt: false, rt: false }, { lt: 0.5, rt: 0.5 }).ltPress, false);
});

test('nav: memory defaults when storage throws or holds junk, and round-trips', () => {
    const boom = { getItem() { throw new Error('no'); }, setItem() { throw new Error('no'); } };
    assert.deepEqual(Nav.readMemory(boom), { v: 1, category: 'everything', pages: {} });
    Nav.writeMemory(boom, {});     // must not throw
    const store = {}; const ls = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } };
    assert.equal(Nav.readMemory(ls).category, 'everything');
    ls.setItem(Nav.MEMORY_KEY, 'not json');
    assert.equal(Nav.readMemory(ls).category, 'everything');
    const mem = { v: 1, category: 'wii', pages: { switch: { page: 2, path: 'switch/A.nsp' } } };
    Nav.writeMemory(ls, mem);
    assert.deepEqual(Nav.readMemory(ls), mem);
});

test('movies and shows sort after games, before games from the other computer', () => {
    const list = [
        { title: 'Z game', kind: 'game', categoryId: 'wii' },
        { title: 'A film', kind: 'movie', categoryId: 'movies' },
        { title: 'Remote', kind: 'game', remote: true, categoryId: 'wii' },
        { title: 'M show', kind: 'show', categoryId: 'series', favorite: true, status: 'star' },
        { title: 'A game', kind: 'game', categoryId: 'wii' }
    ];
    assert.deepStrictEqual(Nav.sortTiered(list).map(g => g.title), ['A game', 'Z game', 'M show', 'A film', 'Remote']);
});

test('continue watching lists media with resume, newest first; recently played ignores media', () => {
    const cats = [{ id: 'continue', type: 'virtual', rule: 'continue' }, { id: 'recent', type: 'virtual', rule: 'recent' }];
    const list = [
        { title: 'Old', kind: 'movie', resume: { updatedAt: 1 }, lastPlayed: 0 },
        { title: 'New', kind: 'show', resume: { updatedAt: 9 }, lastPlayed: 0 },
        { title: 'Plain', kind: 'movie', lastPlayed: 0 }
    ];
    assert.deepStrictEqual(Nav.itemsIn('continue', cats, list).map(g => g.title), ['New', 'Old']);
    assert.deepStrictEqual(Nav.itemsIn('recent', cats, list), []);
});
