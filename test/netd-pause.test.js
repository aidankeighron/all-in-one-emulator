// S6 pause rule with real emu-netd x2 in test LAN mode (P2 step 4): while a game runs (Node's isGameRunning() ->
// `game.running`) no bytes move, on either side; when it stops the job resumes by itself; with "pause transfers
// while playing" turned off a running game does not stop transfers.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { netdOrSkip } = require('./netd-bin');
const { makeMesh, randomFile, sha256File, gameItem, waitCatalog, waitEvent, job } = require('./netd-mesh');

const SIZE = 24 << 20;
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('no bytes move while a game runs on the receiver or the source; resumes by itself afterwards', { timeout: 120000 }, async t => {
    const bin = netdOrSkip(t);
    if (!bin) return;
    const mesh = await makeMesh(bin, 2, { prefix: 'netd-pause' });
    const [a, b] = mesh.devs;
    try {
        const src = path.join(mesh.root, 'b-roms', 'game.sfc');
        const sha = randomFile(src, SIZE);
        await b.call('serve.set', { items: [gameItem(src, sha)] });
        const dest = path.join(mesh.root, 'a-roms');
        fs.mkdirSync(dest);
        await a.call('paths.set', { roots: [dest] });
        await waitCatalog(a, sha, b.id);
        assert.strictEqual((await a.call('settings.get')).pauseWhilePlaying, true, 'on by default');

        // Receiver plays a game
        const r = await a.call('game.running', { on: true });
        assert.deepStrictEqual(r, { gameRunning: true, paused: true });
        const p1 = path.join(dest, 'one.sfc.part');
        await a.call('transfer.start', { jobId: 'one', sha256: sha, size: SIZE, partPath: p1 });
        await sleep(1500);
        let j = await job(a, 'one');
        assert.strictEqual(j.received, 0, 'no bytes while the receiver plays');
        assert.strictEqual(j.state, 'paused');
        await a.call('game.running', { on: false });
        await waitEvent(a, 'transfer.done', d => d.jobId === 'one');
        assert.strictEqual(sha256File(p1), sha);

        // Source plays a game
        await b.call('game.running', { on: true });
        const p2 = path.join(dest, 'two.sfc.part');
        await a.call('transfer.start', { jobId: 'two', sha256: sha, size: SIZE, partPath: p2 });
        await sleep(1500);
        j = await job(a, 'two');
        assert.strictEqual(j.received, 0, 'no bytes while the source plays');
        assert.strictEqual(j.state, 'waiting');
        assert.match(j.message, /game/);
        await b.call('game.running', { on: false });
        await waitEvent(a, 'transfer.done', d => d.jobId === 'two');
        assert.strictEqual(sha256File(p2), sha);

        // The owner turned the rule off: transfers continue during a game
        const s = await a.call('settings.set', { pauseWhilePlaying: false });
        assert.strictEqual(s.settings.pauseWhilePlaying, false);
        assert.strictEqual(s.restarting, false);
        assert.deepStrictEqual(await a.call('game.running', { on: true }), { gameRunning: true, paused: false });
        const p3 = path.join(dest, 'three.sfc.part');
        await a.call('transfer.start', { jobId: 'three', sha256: sha, size: SIZE, partPath: p3 });
        await waitEvent(a, 'transfer.done', d => d.jobId === 'three');
        assert.strictEqual(sha256File(p3), sha);
    } finally {
        await mesh.stop();
    }
});
