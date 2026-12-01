const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const roms = require('../ui/lib/roms');
const manifest = require('../emulators.json');
const { createItemStore, KEEP_MISSING_MS } = require('../ui/lib/items');
const { createHashCache } = require('../ui/lib/contenthash');

function setup() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'items-'));
    const romsDir = path.join(root, 'roms');
    for (const f of ['wii', 'gamecube', 'switch']) fs.mkdirSync(path.join(romsDir, f), { recursive: true });
    let t = 1_000_000;
    const make = () => createItemStore({
        dir: path.join(root, 'items'), manifest, getRomsDir: () => romsDir,
        hashCache: createHashCache({ file: path.join(root, 'items', 'hashes.json') }),
        now: () => t, log: () => {}
    });
    return { root, romsDir, store: make(), make, advance: ms => { t += ms; }, put: (rel, data) => fs.writeFileSync(path.join(romsDir, rel), data) };
}

test('items: ids and fields equal roms.scanGames', async () => {
    const s = setup();
    s.put('wii/Wii Sports (USA).iso', 'aaa');
    s.put('gamecube/Melee.iso', 'bbb');
    s.put('switch/Zelda [0100][v0].nsp', 'ccc');
    const list = await s.store.refresh();
    const scan = roms.scanGames(s.romsDir, manifest);
    assert.equal(list.length, scan.length);
    for (const g of scan) {
        const r = s.store.get(g.id);
        assert.ok(r, g.path);
        assert.deepEqual([r.id, r.title, r.game.console, r.game.emulator, r.path, r.categoryId, r.kind, r.root],
            [g.id, g.title, g.console, g.emulator, g.path, g.console, 'game', 'games']);
    }
    await s.store.settle();
});

test('items: three files with identical bytes are three items', async () => {
    const s = setup();
    for (const n of ['a', 'b', 'c']) s.put(`wii/${n}.iso`, 'x');
    const list = await s.store.refresh();
    await s.store.settle();
    assert.equal(list.length, 3);
    assert.equal(new Set(list.map(r => r.id)).size, 3);
    assert.equal(new Set(s.store.list().map(r => r.contentKey)).size, 1);
});

test('items: renaming a file in the same folder keeps its id', async () => {
    const s = setup();
    s.put('wii/Old.iso', 'some game bytes');
    await s.store.refresh(); await s.store.settle();
    const id = s.store.list()[0].id;
    assert.match(s.store.get(id).contentKey, /^q1:/);
    fs.renameSync(path.join(s.romsDir, 'wii/Old.iso'), path.join(s.romsDir, 'wii/New Name.iso'));
    await s.store.refresh(); await s.store.settle();
    const all = s.store.list({ includeMissing: true });
    assert.equal(all.length, 1);
    assert.equal(all[0].id, id);
    assert.equal(all[0].path, 'wii/New Name.iso');
    assert.equal(all[0].title, 'New Name');
});

test('items: moving wii -> gamecube keeps the id and changes categoryId; survives a restart', async () => {
    const s = setup();
    s.put('wii/Game.iso', 'bytes of a game');
    await s.store.refresh(); await s.store.settle();
    const id = s.store.list()[0].id;
    fs.renameSync(path.join(s.romsDir, 'wii/Game.iso'), path.join(s.romsDir, 'gamecube/Game.iso'));
    const store2 = s.make();      // new process: reads items.json
    await store2.refresh(); await store2.settle();
    const all = store2.list({ includeMissing: true });
    assert.equal(all.length, 1);
    assert.equal(all[0].id, id);
    assert.equal(all[0].categoryId, 'gamecube');
    assert.equal(all[0].game.console, 'gamecube');
    assert.equal(all[0].missingSince, null);
});

test('items: a new file at an old path gets its own id when the old id moved away', async () => {
    const s = setup();
    s.put('wii/Game.iso', 'first game');
    await s.store.refresh(); await s.store.settle();
    const id = s.store.list()[0].id;
    fs.renameSync(path.join(s.romsDir, 'wii/Game.iso'), path.join(s.romsDir, 'gamecube/Game.iso'));
    await s.store.refresh(); await s.store.settle();
    s.put('wii/Game.iso', 'a different game');
    await s.store.refresh(); await s.store.settle();
    const all = s.store.list();
    assert.equal(all.length, 2);
    assert.equal(s.store.get(id).path, 'gamecube/Game.iso');
    assert.equal(new Set(all.map(r => r.id)).size, 2);
});

test('items: a deleted file is marked missing and dropped after 30 days', async () => {
    const s = setup();
    s.put('wii/Gone.iso', 'bytes');
    await s.store.refresh(); await s.store.settle();
    const id = s.store.list()[0].id;
    fs.rmSync(path.join(s.romsDir, 'wii/Gone.iso'));
    await s.store.refresh();
    assert.equal(s.store.list().length, 0);
    assert.ok(s.store.get(id).missingSince);
    s.advance(KEEP_MISSING_MS - 1000);
    await s.store.refresh();
    assert.ok(s.store.get(id));
    s.advance(2000);
    await s.store.refresh();
    assert.equal(s.store.get(id), null);
});
