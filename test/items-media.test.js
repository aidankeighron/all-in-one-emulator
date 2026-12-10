const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const manifest = require('../emulators.json');
const { createItemStore } = require('../ui/lib/items');
const { createHashCache } = require('../ui/lib/contenthash');

function setup() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'itemsm-'));
    const romsDir = path.join(root, 'roms'), mediaDir = path.join(root, 'media');
    fs.mkdirSync(path.join(romsDir, 'wii'), { recursive: true });
    fs.mkdirSync(path.join(mediaDir, 'Movies', 'Film (2001)'), { recursive: true });
    const store = createItemStore({
        dir: path.join(root, 'items'), manifest, getRomsDir: () => romsDir, getMediaDir: () => mediaDir,
        hashCache: createHashCache({ file: path.join(root, 'items', 'hashes.json') }), log: () => {}
    });
    return { root, romsDir, mediaDir, store };
}

test('games and media share one store; media id is sha1(categoryId:path)', async () => {
    const s = setup();
    fs.writeFileSync(path.join(s.romsDir, 'wii', 'Game.iso'), 'game bytes');
    const rel = 'Movies/Film (2001)/Film.2001.mkv';
    fs.writeFileSync(path.join(s.mediaDir, ...rel.split('/')), 'movie bytes');
    await s.store.refresh();
    await s.store.settle();
    const list = s.store.list();
    const movie = list.find(r => r.root === 'media');
    assert.equal(movie.id, crypto.createHash('sha1').update(`movies:${rel}`).digest('hex').slice(0, 12));
    assert.equal(movie.kind, 'movie');
    assert.equal(movie.media.year, 2001);
    assert.equal(list.filter(r => r.root === 'games').length, 1);
});

test('renaming a movie keeps its id and content key; a vanished one is marked missing without touching games', async () => {
    const s = setup();
    fs.writeFileSync(path.join(s.romsDir, 'wii', 'Game.iso'), 'game bytes');
    const a = path.join(s.mediaDir, 'Movies', 'Film (2001)', 'Film.mkv');
    fs.writeFileSync(a, 'movie bytes '.repeat(50));
    await s.store.refresh(); await s.store.settle();
    const before = s.store.list().find(r => r.root === 'media');
    assert.ok(before.contentKey);
    const b = path.join(s.mediaDir, 'Movies', 'Film (2001)', 'Renamed.mkv');
    fs.renameSync(a, b);
    await s.store.refresh(); await s.store.settle();
    const after = s.store.list().find(r => r.root === 'media');
    assert.equal(after.id, before.id);
    assert.equal(after.contentKey, before.contentKey);
    assert.match(after.path, /Renamed\.mkv$/);
    fs.unlinkSync(b);
    await s.store.refresh();
    assert.equal(s.store.list().filter(r => r.root === 'media').length, 0);
    assert.equal(s.store.list().filter(r => r.root === 'games').length, 1);
    assert.ok(s.store.get(before.id).missingSince);
});

test('ensureContentKey gives a q1: key at once for a fresh record, null when the file is gone', async () => {
    const s = setup();
    const f = path.join(s.mediaDir, 'Movies', 'Film (2001)', 'Film.mkv');
    fs.writeFileSync(f, 'abc'.repeat(100));
    await s.store.refresh();
    const rec = s.store.list().find(r => r.root === 'media');
    const key = await s.store.ensureContentKey(rec.id);
    assert.match(key, /^q1:/);
    assert.equal(await s.store.ensureContentKey('nope'), null);
    await s.store.settle();
});
