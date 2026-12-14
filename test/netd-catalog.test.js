// S6 catalogs with real emu-netd x4 in test LAN mode (plans/round3/P2-s6-device-network.md step 3): three devices in
// one group list each other's items with source names; a fourth device outside the group sees nothing and is never a
// peer; a removed device's catalog disappears from the others within one sync round and it is cut off.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { netdOrSkip } = require('./netd-bin');
const { makeMesh, randomFile, gameItem, waitFor } = require('./netd-mesh');

test('three devices list each other\'s items; a non-member sees nothing; a removed device disappears', { timeout: 120000 }, async t => {
    const bin = netdOrSkip(t);
    if (!bin) return;
    const mesh = await makeMesh(bin, 4, { prefix: 'netd-catalog', pair: 3 });
    const [a, b, c, stranger] = mesh.devs;
    try {
        assert.deepStrictEqual((await a.call('settings.get')).relays, 'off', 'relays are off by default (owner decision)');
        // The stranger starts its own group and offers something too
        await stranger.call('group.create', { groupName: 'Not yours' });
        const files = {};
        for (const d of mesh.devs) {
            const f = path.join(mesh.root, `roms-${d.i}`, `game${d.i}.sfc`);
            const sha = randomFile(f, 100000 + d.i);
            files[d.i] = sha;
            const r = await d.call('serve.set', { items: [gameItem(f, sha, { title: `Game of ${d.name}` })] });
            assert.strictEqual(r.served, 1);
        }
        // Each member lists the other two members' items, with the source's name, online
        const want = { [a.i]: [b, c], [b.i]: [a, c], [c.i]: [a, b] };
        for (const d of [a, b, c]) {
            const list = await waitFor(async () => {
                const v = await d.call('catalog.list');
                return want[d.i].every(o => v.some(e => e.sha256 === files[o.i] && e.sources.some(s => s.deviceId === o.id && s.online))) && v;
            }, { timeoutMs: 30000, what: `${d.name} lists the others` });
            assert.ok(!list.some(e => e.sha256 === files[d.i]), 'own items are not listed as remote');
            assert.ok(!list.some(e => e.sha256 === files[stranger.i]), 'nothing from outside the group');
            const e = list.find(x => x.sha256 === files[want[d.i][0].i]);
            assert.strictEqual(e.sources[0].name, want[d.i][0].name);
            assert.strictEqual(e.title, `Game of ${want[d.i][0].name}`);
            assert.strictEqual(e.game.fileName, `game${want[d.i][0].i}.sfc`);
            assert.strictEqual(e.absPath, undefined, 'no paths in a catalog');
            const peers = await d.call('peers.list');
            assert.strictEqual(peers.length, 2);
            assert.ok(peers.every(p => p.online && p.path === 'direct' && p.catalogGeneration > 0));
            assert.ok(!peers.some(p => p.deviceId === stranger.id));
        }
        // The stranger sees no member, no catalog
        assert.deepStrictEqual(await stranger.call('catalog.list'), []);
        assert.deepStrictEqual(await stranger.call('peers.list'), []);
        assert.ok(a.events.some(e => e.ev === 'peers.changed') && a.events.some(e => e.ev === 'catalog.changed'));

        // A changed catalog reaches the others (generation bumps)
        const f2 = path.join(mesh.root, 'roms-1', 'second.sfc');
        const sha2 = randomFile(f2, 5000);
        await b.call('serve.set', { items: [gameItem(path.join(mesh.root, 'roms-1', 'game1.sfc'), files[b.i]), gameItem(f2, sha2)] });
        await waitFor(async () => (await a.call('catalog.list')).some(e => e.sha256 === sha2), { timeoutMs: 15000, what: 'new item on A' });

        // A removes C: B drops C's catalog and peer within one sync round; C is cut off from both
        await a.call('group.remove', { deviceId: c.id });
        for (const d of [a, b]) {
            await waitFor(async () => {
                const [v, p] = [await d.call('catalog.list'), await d.call('peers.list')];
                return !v.some(e => e.sha256 === files[c.i]) && !p.some(x => x.deviceId === c.id);
            }, { timeoutMs: 15000, what: `${d.name} forgets the removed device` });
        }
        await waitFor(async () => (await c.call('peers.list')).every(p => !p.online), { timeoutMs: 20000, what: 'removed device cut off' });
        assert.ok((await b.call('group.state')).removed.includes(c.id), 'the remove reached B by gossip');
        // ... and stays cut off
        await new Promise(r => setTimeout(r, 1500));
        assert.ok((await c.call('peers.list')).every(p => !p.online));
    } finally {
        await mesh.stop();
    }
});
