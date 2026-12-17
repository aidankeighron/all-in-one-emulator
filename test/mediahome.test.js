const test = require('node:test');
const assert = require('node:assert');
const M = require('../ui/assets/mediahome.js');

const mv = (id, o = {}) => ({ id, title: id, kind: 'movie', ...o });
const sh = (id, o = {}) => ({ id, title: id, kind: 'show', ...o });

test('status colours', () => {
    assert.strictEqual(M.statusOf(mv('a', { favorite: true, watched: true })), 'fav');
    assert.strictEqual(M.statusOf(mv('a', { watched: true })), 'done');
    assert.strictEqual(M.statusOf(sh('s', { unwatched: 0 })), 'done');
    assert.strictEqual(M.statusOf(sh('s', { unwatched: 3 })), 'new');
    assert.strictEqual(M.statusOf(mv('a', { backlog: true })), 'new');
    assert.ok(M.backlogOf(mv('a', { backlog: true })));
    assert.ok(!M.backlogOf(mv('a', { backlog: true, watched: true })));
});

test('continue row: newest first, capped, absent when nothing to resume', () => {
    const items = [mv('a', { resume: { updatedAt: 1 } }), mv('b'), sh('c', { resume: { updatedAt: 9 } }), mv('d', { resume: { updatedAt: 5 } })];
    assert.deepStrictEqual(M.continueRow(items, 2).map(t => t.id), ['c', 'd']);
    const none = M.build([mv('x'), mv('y')], 'rows', 6, 24);
    assert.strictEqual(none.rows[0][0].label, 'Movies & series');
});

test('rows layout: first page has the continue row, rest excludes those items, paging works', () => {
    const items = [mv('r1', { resume: { updatedAt: 2 } }), mv('r2', { resume: { updatedAt: 1 } })];
    for (let i = 0; i < 30; i++) items.push(mv('m' + i));
    const b = M.build(items, 'rows', 6, 12);
    assert.strictEqual(b.rows[0][0].label, 'Continue watching');
    assert.deepStrictEqual(b.rows[0][0].items.map(t => t.id), ['r1', 'r2']);
    assert.strictEqual(b.pages[0].length, 2 + 6);               // one row left for 1 more row of 6 (12 - 6)
    assert.ok(!b.pages[1].some(t => t.id === 'r1'));
    assert.strictEqual(b.pages.flat().length, 32);
    assert.strictEqual(b.pages.length, b.rows.length);
});

test('shelf layout: movies and series, empty shelf left out', () => {
    const b = M.build([mv('a'), sh('s'), mv('b')], 'shelf', 6, 24);
    assert.deepStrictEqual(b.rows[0].map(r => r.label), ['Movies', 'Series']);
    const only = M.build([mv('a')], 'shelf', 6, 24);
    assert.deepStrictEqual(only.rows[0].map(r => r.label), ['Movies']);
    assert.deepStrictEqual(M.build([], 'shelf', 6, 24).pages, []);
});

test('move: edges and column keeping', () => {
    const L = [2, 6, 6];
    assert.deepStrictEqual(M.move(L, 0, 'left'), { idx: 0, out: 'left' });
    assert.deepStrictEqual(M.move(L, 1, 'right'), { idx: 1, out: 'right' });
    assert.deepStrictEqual(M.move(L, 1, 'down'), { idx: 3, out: null });        // short row 1 col 1 -> row 2 col 1
    assert.deepStrictEqual(M.move(L, 7, 'up'), { idx: 1, out: null });          // col 5 -> row 0 clamps to last
    assert.deepStrictEqual(M.move(L, 0, 'up'), { idx: 0, out: 'up' });
    assert.deepStrictEqual(M.move(L, 13, 'down'), { idx: 13, out: 'down' });
    assert.strictEqual(M.move([10, 4], 5, 'down', true).idx, 10 + Math.round(5 * 3 / 9));
    assert.strictEqual(M.entry(L, 'bottom', 3), 8 + 3);
    assert.strictEqual(M.entry(L, 'top', 9), 1);
});
