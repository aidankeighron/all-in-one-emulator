// Node's download queue (ui/lib/downloads.js) driven through a REAL emu-netd with real registered roots:
//  - the games folder is reached through a symlink (and netd stores roots in canonical form, `\\?\C:\...` on Windows): the
//    .part path Node sends must still be accepted (it used to fail with bad_path);
//  - netd is killed while a job is active: after it restarts and the menu's "ready" handler runs, the job starts again
//    and the file arrives (the queue used to stay "active" forever).
// On Windows the symlink part is skipped (creating one needs a privilege); the canonical `\\?\` form is still exercised.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { netdOrSkip } = require('./netd-bin');
const { makeMesh, randomFile, sha256File, gameItem, waitCatalog, waitFor } = require('./netd-mesh');
const { createDownloads } = require('../ui/lib/downloads');

const MiB = 1 << 20;
const manifest = { emulators: [{ id: 'retroarch', name: 'RetroArch', folders: ['snes'], extensions: ['sfc'] }] };

test('downloads queue through a real netd: symlinked roots work; a netd restart does not freeze the queue', { timeout: 180000 }, async t => {
    const bin = netdOrSkip(t);
    if (!bin) return;
    const mesh = await makeMesh(bin, 2, { prefix: 'netd-dlq' });
    const [a, b] = mesh.devs;
    try {
        const real = path.join(mesh.root, 'a-real-roms');
        fs.mkdirSync(real);
        let romsDir = real;
        if (process.platform !== 'win32') { romsDir = path.join(mesh.root, 'a-link-roms'); fs.symlinkSync(real, romsDir, 'dir'); }
        const small = path.join(mesh.root, 'b-roms', 'small.sfc'), big = path.join(mesh.root, 'b-roms', 'big.sfc');
        const shaSmall = randomFile(small, 2 * MiB), shaBig = randomFile(big, 64 * MiB);
        await b.call('serve.set', { items: [gameItem(small, shaSmall), gameItem(big, shaBig)] });
        await a.call('paths.set', { roots: [romsDir] });
        await waitCatalog(a, shaSmall, b.id);
        await waitCatalog(a, shaBig, b.id);

        const devices = { transferStart: j => a.call('transfer.start', j), transferCancel: (jobId, discard) => a.call('transfer.cancel', { jobId, discard: !!discard }), transferForget: jobId => a.call('transfer.forget', { jobId }) };
        const dl = createDownloads({ file: path.join(mesh.root, 'downloads.json'), devices, getPaths: () => ({ romsDir, mediaDir: null }), manifest, hashFile: async f => sha256File(f), log: () => {} });
        a.s.on('event', (name, data) => { if (name.startsWith('transfer.')) dl.onEvent(name, data).catch(() => {}); });
        const entry = (sha, name) => ({ sha256: sha, size: fs.statSync(name).size, kind: 'game', categoryId: 'snes', title: path.basename(name), game: { emulator: 'retroarch', console: 'snes', fileName: path.basename(name) } });

        // 1. a plain download to a root reached through a symlink
        const j1 = await dl.enqueue(entry(shaSmall, small));
        await waitFor(() => dl.list().find(j => j.id === j1.id).state === 'done' || dl.list().find(j => j.id === j1.id).state === 'failed', { timeoutMs: 60000, what: 'small file finished' });
        const done = dl.list().find(j => j.id === j1.id);
        assert.strictEqual(done.state, 'done', done.error || '');
        assert.strictEqual(sha256File(path.join(real, 'snes', 'small.sfc')), shaSmall);

        // 2. netd is killed while the big file is active; the menu's ready handler (paths, then onNetdReady) revives it
        const j2 = await dl.enqueue(entry(shaBig, big));
        await waitFor(() => (dl.list().find(j => j.id === j2.id).received || 0) > 4 * MiB, { timeoutMs: 60000, stepMs: 20, what: 'big file under way' });
        const oldPid = a.s.pid;
        process.kill(oldPid, 'SIGKILL');
        await waitFor(() => a.s.pid && a.s.pid !== oldPid && a.s.status().running, { timeoutMs: 20000, what: 'supervisor restarted netd' });
        await a.call('paths.set', { roots: [romsDir] });
        await dl.onNetdReady();
        await waitFor(() => ['done', 'failed'].includes(dl.list().find(j => j.id === j2.id).state), { timeoutMs: 120000, what: 'big file finished after the restart' });
        const done2 = dl.list().find(j => j.id === j2.id);
        assert.strictEqual(done2.state, 'done', done2.error || '');
        assert.strictEqual(sha256File(path.join(real, 'snes', 'big.sfc')), shaBig);
    } finally { await mesh.stop(); }
});
