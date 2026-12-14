const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createItemState } = require('../ui/lib/itemstate');

// A stand-in for config.js with the same shapes, so the test never touches the real config file
function fakeLegacy() {
    const d = { favorites: [], backlog: [], lastPlayed: {} };
    return {
        d,
        getFavorites: () => [...d.favorites], getBacklog: () => [...d.backlog], getLastPlayed: () => ({ ...d.lastPlayed }),
        setGameStatus(p, s) { d.favorites = d.favorites.filter(x => x !== p); d.backlog = d.backlog.filter(x => x !== p); if (s === 'star') d.favorites.push(p); if (s === 'backlog') d.backlog.push(p); return true; },
        recordLastPlayed(p, t) { d.lastPlayed[p] = t; return true; }
    };
}
const make = () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'istate-')), 'items', 'state.json');
    const legacy = fakeLegacy();
    return { file, legacy, make: () => createItemState({ file, legacy, now: () => 5000, log: () => {} }) };
};
const item = { id: 'abc123abc123', path: 'wii/A.iso' };

test('itemstate: marks are no longer mirrored into legacy config keys (owner approved, S11) and survive a restart', () => {
    const c = make();
    const s = c.make();
    s.setMark(item, 'star');
    assert.deepEqual(c.legacy.d.favorites, []);
    s.setMark(item, 'backlog');
    assert.deepEqual([c.legacy.d.favorites, c.legacy.d.backlog], [[], []]);
    assert.equal(c.make().getMark(item), 'backlog');
    s.setMark(item, 'none');
    assert.equal(c.make().getMark(item), 'none');
    assert.equal(s.setMark(item, 'bogus'), false);
});

test('itemstate: last played in legacy config is still read, but no longer written; max of both wins', () => {
    const c = make();
    const s = c.make();
    c.legacy.d.lastPlayed['wii/A.iso'] = 900;
    assert.equal(s.getLastPlayed(item), 900);
    s.recordPlayed(item, 1200);
    assert.equal(c.legacy.d.lastPlayed['wii/A.iso'], 900);
    assert.equal(s.getLastPlayed(item), 1200);
    c.legacy.d.lastPlayed['wii/A.iso'] = 2000;
    assert.equal(s.getLastPlayed(item), 2000);
});

test('itemstate: marks only in legacy config are read, and importLegacy copies them once without deleting anything', () => {
    const c = make();
    c.legacy.d.favorites = ['wii/A.iso'];
    c.legacy.d.backlog = ['wii/B.iso'];
    const s = c.make();
    const b = { id: 'bbbbbbbbbbbb', path: 'wii/B.iso' };
    assert.equal(s.getMark(item), 'star');
    assert.equal(s.importLegacy([item, b, { id: 'cccccccccccc', path: 'wii/C.iso' }]), true);
    assert.equal(s.importLegacy([item]), false, 'only once');
    assert.deepEqual(c.legacy.d.favorites, ['wii/A.iso']);
    assert.deepEqual(c.legacy.d.backlog, ['wii/B.iso']);
    c.legacy.d.favorites = [];      // an older build un-stars it; state.json still has the star, and that is fine for one version
    const again = c.make();
    assert.equal(again.isMigrated(), true);
    assert.equal(again.getMark(b), 'backlog');
});

test('itemstate: watch positions are keyed by content key; newer files are never overwritten', () => {
    const c = make();
    const s = c.make();
    s.setWatch('q1:abc', { positionSec: 30, durationSec: 100, watched: false });
    assert.equal(c.make().getWatch('q1:abc').positionSec, 30);
    fs.writeFileSync(c.file, JSON.stringify({ schemaVersion: 7, items: {}, watch: {} }));
    const before = fs.readFileSync(c.file, 'utf8');
    const n = c.make();
    n.setMark(item, 'star');
    assert.equal(fs.readFileSync(c.file, 'utf8'), before);
});

test('itemstate: clearing a mark is not undone by an old key still in config.json', () => {
    const c = make();
    c.legacy.d.favorites.push('wii/A.iso');
    const s = c.make();
    assert.equal(s.getMark(item), 'star');
    s.setMark(item, 'none');
    assert.equal(c.make().getMark(item), 'none');
});
