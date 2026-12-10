// S13 step 8: an older build that finds a file written by a newer build (higher schemaVersion) reads it and never overwrites it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const manifest = require('../emulators.json');
const { createImporter } = require('../ui/lib/importer');
const { createItemStore } = require('../ui/lib/items');
const { createHashCache } = require('../ui/lib/contenthash');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'older-'));
const newerFile = (file, body) => { fs.mkdirSync(path.dirname(file), { recursive: true }); const text = JSON.stringify({ schemaVersion: 99, ...body }); fs.writeFileSync(file, text); return text; };

test('importer: watched.json and review.json from a newer version are left untouched', async () => {
    const dir = tmp(), watchedDir = tmp();
    const w = newerFile(path.join(dir, 'watched.json'), { folders: [], future: true });
    const r = newerFile(path.join(dir, 'review.json'), { candidates: [], future: true });
    const imp = createImporter({ manifest, dir, getRomsDir: () => tmp(), getMediaDir: () => tmp(), items: { refresh: async () => [], list: () => [] }, mover: {}, journal: {}, log: () => {} });
    try { await imp.addWatched(watchedDir); } catch { /* may need more collaborators: the file is what matters */ }
    assert.equal(fs.readFileSync(path.join(dir, 'watched.json'), 'utf8'), w);
    assert.equal(fs.readFileSync(path.join(dir, 'review.json'), 'utf8'), r);
});

test('items: items.json from a newer version is not overwritten', async () => {
    const root = tmp(), romsDir = path.join(root, 'roms');
    for (const f of ['wii', 'gamecube', 'switch']) fs.mkdirSync(path.join(romsDir, f), { recursive: true });
    fs.writeFileSync(path.join(romsDir, 'wii', 'A Game.iso'), 'x');
    const file = path.join(root, 'items', 'items.json');
    const text = newerFile(file, { items: {}, future: true });
    const store = createItemStore({ dir: path.join(root, 'items'), manifest, getRomsDir: () => romsDir, hashCache: createHashCache({ file: path.join(root, 'items', 'hashes.json') }), log: () => {} });
    await store.refresh();
    assert.equal(fs.readFileSync(file, 'utf8'), text);
});
