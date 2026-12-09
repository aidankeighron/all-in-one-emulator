const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const fsbrowse = require('../ui/lib/fsbrowse');

function tree() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fsb-'));
    fs.mkdirSync(path.join(d, 'B'));
    fs.mkdirSync(path.join(d, 'a'));
    fs.mkdirSync(path.join(d, '.hidden'));
    fs.writeFileSync(path.join(d, 'file.txt'), 'x');
    return d;
}

test('lists directories only, sorted, hidden skipped', () => {
    const d = tree();
    try {
        const r = fsbrowse.list(d);
        assert.deepStrictEqual(r.entries.map(e => e.name), ['a', 'B']);
        assert.strictEqual(r.parent, path.dirname(d));
        assert.strictEqual(fsbrowse.list(d, { showHidden: true }).entries.length, 3);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('empty path lists shortcuts; relative paths and unreadable folders are errors', () => {
    const r = fsbrowse.list('');
    assert.strictEqual(r.path, '');
    assert.ok(Array.isArray(r.entries));
    assert.throws(() => fsbrowse.list('relative/dir'), { code: 'invalid' });
    assert.throws(() => fsbrowse.list(path.join(os.tmpdir(), 'does-not-exist-xyz')), { code: 'unreadable' });
});

test('.. above a root is refused', () => {
    const d = tree();
    try {
        assert.throws(() => fsbrowse.list(path.dirname(d), { roots: [d] }), { code: 'forbidden' });
        assert.throws(() => fsbrowse.list(path.join(d, '..', 'x'), { roots: [d] }), { code: 'forbidden' });
        const top = fsbrowse.list(d, { roots: [d] });
        assert.strictEqual(top.parent, '');                       // cannot go up past the root
        const sub = fsbrowse.list(path.join(d, 'a'), { roots: [d] });
        assert.strictEqual(sub.parent, d);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('shortcuts only include folders that exist', () => {
    const s = fsbrowse.shortcuts({ platform: 'linux', home: '/nonexistent-home', exists: p => p === '/nonexistent-home' });
    assert.deepStrictEqual(s, [{ name: 'Home', path: '/nonexistent-home' }]);
});
