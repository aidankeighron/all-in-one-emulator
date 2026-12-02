const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { quickKey, createHashCache, createFullHashQueue } = require('../ui/lib/contenthash');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chash-'));
const write = (name, buf) => { const f = path.join(dir, name); fs.writeFileSync(f, buf); return f; };
const MIB = 1024 * 1024;

test('quickKey: stable, equal for same bytes, different for different files', async () => {
    const a = write('a', Buffer.from('hello world'));
    const b = write('b', Buffer.from('hello world'));
    const c = write('c', Buffer.from('hello worle'));
    assert.match(await quickKey(a), /^q1:[0-9a-f]{64}$/);
    assert.equal(await quickKey(a), await quickKey(a));
    assert.equal(await quickKey(a), await quickKey(b));
    assert.notEqual(await quickKey(a), await quickKey(c));
});

test('quickKey: a byte changed in the first or last MiB changes the key; works for 0 bytes and 3 MiB', async () => {
    const empty = write('empty', Buffer.alloc(0));
    assert.match(await quickKey(empty), /^q1:/);
    const base = Buffer.alloc(3 * MIB, 7);
    const f = write('big', base);
    const k = await quickKey(f);
    const first = Buffer.from(base); first[10] ^= 1;
    const last = Buffer.from(base); last[last.length - 5] ^= 1;
    const middle = Buffer.from(base); middle[MIB + MIB / 2] ^= 1;   // outside both ranges
    assert.notEqual(await quickKey(write('first', first)), k);
    assert.notEqual(await quickKey(write('last', last)), k);
    assert.equal(await quickKey(write('middle', middle)), k);
});

test('quickKey: a sparse 5 GiB file is fast', async () => {
    const f = path.join(dir, 'sparse');
    fs.writeFileSync(f, '');
    try { fs.truncateSync(f, 5 * 1024 * MIB); } catch { return; }
    const t = Date.now();
    await quickKey(f);
    assert.ok(Date.now() - t < 1000);
    fs.rmSync(f);
});

test('hash cache: returns entries only when size and mtime match', () => {
    const c = createHashCache({});
    c.put('games', 'wii/a.iso', { size: 5, mtimeMs: 10 }, { contentKey: 'q1:x' });
    assert.equal(c.get('games', 'wii/a.iso', { size: 5, mtimeMs: 10 }).contentKey, 'q1:x');
    assert.equal(c.get('games', 'wii/a.iso', { size: 6, mtimeMs: 10 }), null);
    assert.equal(c.get('games', 'wii/a.iso', { size: 5, mtimeMs: 11 }), null);
});

test('full hash queue: computes sha256, pauses while busy and resumes after', async () => {
    const data = crypto.randomBytes(200000);
    const f = write('full', data);
    const cache = createHashCache({});
    let busy = true;
    const q = createFullHashQueue({ cache, isBusy: () => busy, pollMs: 30 });
    q.enqueue({ root: 'games', path: 'wii/full', abs: f });
    await new Promise(r => setTimeout(r, 200));
    assert.equal(q.pending(), 1, 'still waiting while busy');
    assert.equal(cache.get('games', 'wii/full', fs.statSync(f)), null);
    busy = false;
    for (let i = 0; i < 100 && q.pending(); i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(q.pending(), 0);
    assert.equal(cache.get('games', 'wii/full', fs.statSync(f)).sha256, crypto.createHash('sha256').update(data).digest('hex'));
    q.stop();
});
