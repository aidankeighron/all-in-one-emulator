const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const js = require('../ui/lib/jsonstore');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstore-'));

test('jsonstore: atomic write creates folders and reads back', () => {
    const f = path.join(tmp(), 'a', 'b.json');
    js.writeJsonAtomic(f, { schemaVersion: 1, x: 1 });
    assert.deepEqual(js.readJson(f), { value: { schemaVersion: 1, x: 1 }, from: 'file' });
    assert.deepEqual(fs.readdirSync(path.dirname(f)).filter(n => n.includes('.tmp-')), []);
    if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

test('jsonstore: corrupt file falls back to .bak; missing gives none', () => {
    const f = path.join(tmp(), 'c.json');
    js.writeJsonAtomic(f, { v: 1 });
    js.writeJsonAtomic(f, { v: 2 });
    fs.writeFileSync(f, '{ broken');
    assert.deepEqual(js.readJson(f), { value: { v: 1 }, from: 'bak' });
    assert.equal(js.readJson(f, { fallbackToBak: false }).from, 'none');
    assert.equal(js.readJson(path.join(tmp(), 'nope.json')).from, 'none');
});

test('jsonstore: a newer schemaVersion is flagged so callers do not overwrite it', () => {
    const f = path.join(tmp(), 'n.json');
    js.writeJsonAtomic(f, { schemaVersion: 9, items: {} });
    assert.equal(js.readVersioned(f, 1).newer, true);
    assert.equal(js.readVersioned(f, 9).newer, false);
});

test('jsonstore: a hash cache on a newer file never writes it', () => {
    const f = path.join(tmp(), 'h.json');
    js.writeJsonAtomic(f, { schemaVersion: 9, entries: {} });
    const before = fs.readFileSync(f, 'utf8');
    const { createHashCache } = require('../ui/lib/contenthash');
    const c = createHashCache({ file: f });
    c.put('games', 'wii/x.iso', { size: 1, mtimeMs: 1 }, { contentKey: 'q1:a' });
    c.flush();
    assert.equal(fs.readFileSync(f, 'utf8'), before);
});
