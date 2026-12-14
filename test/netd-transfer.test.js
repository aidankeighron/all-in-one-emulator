// S6 transfers with real emu-netd x3 in test LAN mode (P2 step 4). A 64 MiB random file on B:
//   1. cancel at >= 50 %, start again: resumes from the .part + .part.json and finishes, sha256 verified;
//   2. the receiver's netd is SIGKILLed mid-way: after the supervisor restarts it the job resumes (not from 0);
//   3. a byte flipped in the only source after it was hashed: the chunk check fails, the job fails, nothing is placed;
//   4. two sources, the first is killed mid-way: the download completes from the second.
// To stop a transfer at a known point the source is "running a game" (it then answers `paused`).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { netdOrSkip } = require('./netd-bin');
const { makeMesh, randomFile, sha256File, gameItem, waitCatalog, waitEvent, job, waitFor } = require('./netd-mesh');

const MiB = 1 << 20;
const SIZE = 64 * MiB;

test('64 MiB: cancel + resume, receiver killed + resume, corrupt source, source killed with a second source', { timeout: 240000 }, async t => {
    const bin = netdOrSkip(t);
    if (!bin) return;
    const mesh = await makeMesh(bin, 3, { prefix: 'netd-transfer' });
    const [a, b, c] = mesh.devs;
    try {
        const big = path.join(mesh.root, 'b-roms', 'big.sfc');
        const sha = randomFile(big, SIZE);
        const bigOnC = path.join(mesh.root, 'c-roms', 'big.sfc');
        fs.mkdirSync(path.dirname(bigOnC), { recursive: true });
        fs.copyFileSync(big, bigOnC);
        const small = path.join(mesh.root, 'c-roms', 'small.sfc');
        const shaSmall = randomFile(small, 20 * MiB);
        await b.call('serve.set', { items: [gameItem(big, sha)] });
        await c.call('serve.set', { items: [gameItem(small, shaSmall)] });
        const dest = path.join(mesh.root, 'a-roms');
        fs.mkdirSync(dest);
        await a.call('paths.set', { roots: [dest] });
        await waitCatalog(a, sha, b.id);
        await waitCatalog(a, shaSmall, c.id);
        // Writes outside the registered roots, or not to a .part, are refused
        await assert.rejects(a.call('transfer.start', { jobId: 'x', sha256: sha, size: SIZE, partPath: path.join(mesh.root, 'elsewhere', 'big.sfc.part') }), e => e.code === 'bad_path');
        await assert.rejects(a.call('transfer.start', { jobId: 'x', sha256: sha, size: SIZE, partPath: path.join(dest, 'big.sfc') }), e => e.code === 'bad_path');
        await assert.rejects(a.call('transfer.start', { jobId: 'x', sha256: sha, size: SIZE, partPath: `${dest}/../big.sfc.part` }), e => e.code === 'bad_request');

        // Stall a job at >= `frac` by letting the source "start a game"; returns the received bytes then.
        const stallAt = async (src, jobId, frac) => {
            await waitFor(async () => ((await job(a, jobId))?.received || 0) >= SIZE * frac, { timeoutMs: 60000, stepMs: 20, what: `${jobId} at ${frac * 100}%` });
            await src.call('game.running', { on: true });
            await new Promise(r => setTimeout(r, 800)); // in-flight chunks land
            return (await job(a, jobId)).received;
        };

        // 1. Cancel at 50 %, then resume
        const part1 = path.join(dest, 'one.sfc.part');
        await a.call('transfer.start', { jobId: 'one', sha256: sha, size: SIZE, partPath: part1, sources: [b.id] });
        const at = await stallAt(b, 'one', 0.5);
        assert.ok(at >= SIZE / 2 && at < SIZE, `stopped mid-way (${at})`);
        const cancelled = await a.call('transfer.cancel', { jobId: 'one' });
        assert.strictEqual(cancelled.state, 'cancelled');
        assert.ok(fs.existsSync(part1) && fs.existsSync(`${part1}.json`), '.part and .part.json are kept on cancel');
        await b.call('game.running', { on: false });
        const again = await a.call('transfer.start', { jobId: 'one', sha256: sha, size: SIZE, partPath: part1 });
        assert.strictEqual(again.state, 'connecting');
        await waitEvent(a, 'transfer.done', d => d.jobId === 'one');
        const j1 = await job(a, 'one');
        assert.ok(j1.resumedFrom >= SIZE / 2, `resumed from ${j1.resumedFrom}, not from 0`);
        assert.strictEqual(sha256File(part1), sha);
        assert.ok(!fs.existsSync(`${part1}.json`), 'sidecar removed after verify');

        // 2. The receiver's netd is killed mid-way; after the restart the job resumes
        const part2 = path.join(dest, 'two.sfc.part');
        await a.call('transfer.start', { jobId: 'two', sha256: sha, size: SIZE, partPath: part2, sources: [b.id] });
        const at2 = await stallAt(b, 'two', 0.25);
        const oldPid = a.s.pid;
        process.kill(oldPid, 'SIGKILL');
        await waitFor(() => a.s.pid && a.s.pid !== oldPid && a.s.status().running, { timeoutMs: 15000, what: 'supervisor restarted netd' });
        await b.call('game.running', { on: false });
        await waitCatalog(a, sha, b.id);
        const resumed = await a.call('transfer.start', { jobId: 'two', sha256: sha, size: SIZE, partPath: part2 });
        assert.ok(resumed.state === 'connecting' || resumed.state === 'downloading');
        await waitEvent(a, 'transfer.done', d => d.jobId === 'two');
        const j2 = await job(a, 'two');
        assert.ok(j2.resumedFrom > 0 && j2.resumedFrom <= at2, `resumed from ${j2.resumedFrom} (killed at ${at2})`);
        assert.strictEqual(sha256File(part2), sha);

        // 3. A byte flipped in the only source after it was hashed: chunk check fails, job fails, nothing placed
        const warm = path.join(dest, 'warm.sfc.part');
        await a.call('transfer.start', { jobId: 'warm', sha256: shaSmall, size: 20 * MiB, partPath: warm });
        await waitEvent(a, 'transfer.done', d => d.jobId === 'warm'); // C has hashed the file now
        const st = fs.statSync(small);
        const fd = fs.openSync(small, 'r+');
        const byte = Buffer.alloc(1);
        fs.readSync(fd, byte, 0, 1, 12 * MiB);
        byte[0] ^= 0xff;
        fs.writeSync(fd, byte, 0, 1, 12 * MiB);
        fs.closeSync(fd);
        fs.utimesSync(small, st.atime, st.mtime); // same size and mtime: the source cannot tell
        const bad = path.join(dest, 'bad.sfc.part');
        await a.call('transfer.start', { jobId: 'bad', sha256: shaSmall, size: 20 * MiB, partPath: bad });
        const failed = await waitEvent(a, 'transfer.failed', d => d.jobId === 'bad');
        assert.strictEqual(failed.code, 'bad_source');
        assert.ok(!fs.existsSync(bad) && !fs.existsSync(`${bad}.json`) && !fs.existsSync(path.join(dest, 'bad.sfc')), 'nothing placed');
        assert.strictEqual((await job(a, 'bad')).state, 'failed');

        // 4. Two sources (B and C both have the big file); B is killed mid-way; C finishes it
        await c.call('serve.set', { items: [gameItem(bigOnC, sha)] });
        await waitCatalog(a, sha, c.id);
        await c.call('game.running', { on: true }); // only B serves at first
        const part4 = path.join(dest, 'four.sfc.part');
        await a.call('transfer.start', { jobId: 'four', sha256: sha, size: SIZE, partPath: part4 });
        await waitFor(async () => ((await job(a, 'four'))?.received || 0) >= SIZE / 4, { timeoutMs: 60000, stepMs: 20, what: 'four at 25%' });
        const j4 = await job(a, 'four');
        assert.deepStrictEqual([...j4.sources].sort(), [b.id, c.id].sort(), 'both sources are used');
        process.kill(b.s.pid, 'SIGKILL');
        await b.s.stop(); // and it stays down
        await c.call('game.running', { on: false });
        await waitEvent(a, 'transfer.done', d => d.jobId === 'four', 90000);
        assert.strictEqual(sha256File(part4), sha);
        // B was SIGKILLed (no close frame): A notices on the link-health timeout (about 12 s)
        await waitFor(async () => (await a.call('peers.list')).find(p => p.deviceId === b.id).online === false,
            { timeoutMs: 30000, stepMs: 250, what: 'B shown offline' });
    } finally {
        await mesh.stop();
    }
});
