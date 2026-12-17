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

test('nav: Games shows every game (local first, then remote) and no media; Movies and Series only theirs', () => {
    const list = [...items, { title: 'A film', kind: 'movie', categoryId: 'movies' }, { title: 'A show', kind: 'show', categoryId: 'series' }];
    const gc = [{ id: 'games', type: 'virtual', rule: 'games', alwaysShow: true }, { id: 'movies', type: 'movies' }, { id: 'series', type: 'series' }];
    const games = Nav.itemsIn('games', gc, list).map(x => x.title);
    assert.ok(!games.includes('A film') && !games.includes('A show'));
    assert.equal(games.length, items.length);
    assert.equal(games[games.length - 1], 'Remote Wii');
    assert.deepEqual(Nav.itemsIn('movies', gc, list).map(x => x.title), ['A film']);
    assert.deepEqual(Nav.itemsIn('series', gc, list).map(x => x.title), ['A show']);
    assert.deepEqual(Nav.visibleCategories(gc, items).map(c => c.id), ['games']);
    assert.deepEqual(Nav.visibleCategories(gc, list).map(c => c.id), ['games', 'movies', 'series']);
    assert.equal(Nav.stepCategory(Nav.visibleCategories(gc, list), 'series', 1), 'games');
    assert.equal(Nav.stepCategory(Nav.visibleCategories(gc, list), 'games', -1), 'series');
});

test('nav: pagesFor puts remote games on their own pages', () => {
    const local = Array.from({ length: 13 }, (_, i) => g(`L${i}`, 'wii'));
    const remote = Array.from({ length: 2 }, (_, i) => g(`R${i}`, 'wii', { remote: true }));
    assert.deepEqual(Nav.pagesFor([...local, ...remote], 12).map(p => p.length), [12, 1, 2]);
    assert.deepEqual(Nav.pagesFor([], 12), []);
});

test('nav: triggerEdges presses at half a pull and lets go below a quarter (0.5 / 0.25 hysteresis)', () => {
    assert.deepEqual([Nav.TRIGGER_PRESS, Nav.TRIGGER_RELEASE], [0.5, 0.25]);
    let s = { lt: false, rt: false };
    let e = Nav.triggerEdges(s, { lt: 0, rt: 0.5 });          // exactly half way is a press
    assert.deepEqual([e.rt, e.rtPress, e.lt, e.ltPress], [true, true, false, false]);
    e = Nav.triggerEdges(e, { lt: 0, rt: 1 });
    assert.deepEqual([e.rt, e.rtPress], [true, false]);       // held: no second press
    e = Nav.triggerEdges(e, { lt: 0, rt: 0.3 });
    assert.deepEqual([e.rt, e.rtPress], [true, false]);       // between the lines: still held, no flicker
    e = Nav.triggerEdges(e, { lt: 0, rt: 0.2 });
    assert.equal(e.rt, false);
    e = Nav.triggerEdges(e, { lt: 0.55, rt: 0.8 });
    assert.deepEqual([e.rtPress, e.ltPress], [true, true]);
    assert.equal(Nav.triggerEdges({ lt: false, rt: false }, { lt: 0.45, rt: 0.45 }).ltPress, false);
});

test('nav: memory defaults when storage throws or holds junk, and round-trips', () => {
    const boom = { getItem() { throw new Error('no'); }, setItem() { throw new Error('no'); } };
    assert.deepEqual(Nav.readMemory(boom), { v: 1, category: 'games', mode: 'games', pages: {} });
    Nav.writeMemory(boom, {});     // must not throw
    const store = {}; const ls = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } };
    assert.equal(Nav.readMemory(ls).category, 'games');
    ls.setItem(Nav.MEMORY_KEY, 'not json');
    assert.equal(Nav.readMemory(ls).category, 'games');
    const mem = { v: 1, category: 'wii', mode: 'games', pages: { switch: { page: 2, path: 'switch/A.nsp' } } };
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

test('nav: itemsForMode lists games, or movies and shows together; memory keeps the mode', () => {
    const gc = [{ id: 'games', type: 'virtual', rule: 'games', alwaysShow: true }];
    const list = [...items, { title: 'A film', kind: 'movie', categoryId: 'movies' }, { title: 'A show', kind: 'show', categoryId: 'series' }];
    assert.equal(Nav.itemsForMode('games', gc, list).length, items.length);
    assert.deepEqual(Nav.itemsForMode('media', gc, list).map(x => x.title).sort(), ['A film', 'A show']);
    const store = { v: '', getItem() { return this.v; }, setItem(k, v) { this.v = v; } };
    assert.equal(Nav.readMemory(store).mode, 'games');
    store.v = JSON.stringify({ v: 1, category: 'games', pages: {} });
    assert.equal(Nav.readMemory(store).mode, 'games');
    store.v = JSON.stringify({ v: 1, category: 'games', mode: 'media', pages: {} });
    assert.equal(Nav.readMemory(store).mode, 'media');
});
