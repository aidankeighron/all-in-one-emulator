// Helper for the S6 tests that run several real emu-netd in test LAN mode through ui/lib/netd/supervisor.js (not a
// test file). makeMesh() starts n devices in temp config dirs, makes device 0 start "My devices" and pairs the others
// to it with the QR flow (test mode exposes qrText). Files are generated random bytes in the test's temp dir.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { tmpDir, netdProcsMatching, waitFor } = require('./netd-bin');
const { createSupervisor } = require('../ui/lib/netd/supervisor');

const NAMES = ['Desk PC', 'Laptop', 'Living room PC', 'Stranger box'];

async function makeMesh(bin, n, { prefix = 'netd-mesh', env: extraEnv = [], pair = n } = {}) {
    const root = tmpDir(prefix);
    const lan = path.join(root, 'lan');
    fs.mkdirSync(lan);
    const logs = [];
    const devs = [];
    for (let i = 0; i < n; i++) {
        const env = { ...process.env, EMU_NETD_BIN: bin, EMU_NETD_TEST_LAN_DIR: lan, ...(extraEnv[i] || {}) };
        delete env.EMU_NO_NETD;
        const s = createSupervisor({ configDir: path.join(root, `d${i}`), name: NAMES[i], platform: 'linux', env, log: (l, m) => logs.push(`d${i} ${l} ${m}`) });
        const d = { i, s, name: NAMES[i], events: [], call: (m, p) => s.call(m, p || {}) };
        s.on('event', (ev, data) => d.events.push({ ev, data }));
        devs.push(d);
    }
    const ready = await Promise.all(devs.map(d => d.s.start()));
    ready.forEach((r, i) => { devs[i].id = r.deviceId; });
    const phase = (d, ph) => waitFor(async () => (await d.call('pair.status')).phase === ph, { timeoutMs: 15000, what: `${d.name} ${ph}` });
    if (pair > 0) {
        await devs[0].call('group.create', { groupName: 'My devices' });
        for (let i = 1; i < pair; i++) {
            const v = await devs[i].call('pair.start', { mode: 'qr' });
            await devs[0].call('pair.scan', { qrText: v.qrText });
            await phase(devs[0], 'sas');
            await phase(devs[i], 'sas');
            await devs[i].call('pair.decide', { accept: true });
            await devs[0].call('pair.decide', { accept: true });
            await phase(devs[0], 'done');
            await phase(devs[i], 'done');
        }
    }
    async function stop() {
        await Promise.all(devs.map(d => d.s.stop()));
        await waitFor(() => netdProcsMatching(root).length === 0, { what: 'no emu-netd left' });
        fs.rmSync(root, { recursive: true, force: true });
    }
    return { root, lan, devs, logs, stop };
}

/** Write `size` random bytes to `file` (mtime set to a whole second, so tests can restore it exactly). */
function randomFile(file, size) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(file, 'w');
    const block = 4 << 20;
    const h = crypto.createHash('sha256');
    for (let off = 0; off < size; off += block) {
        const b = crypto.randomBytes(Math.min(block, size - off));
        h.update(b);
        fs.writeSync(fd, b);
    }
    fs.closeSync(fd);
    const t = Math.floor(Date.now() / 1000) - 60;
    fs.utimesSync(file, t, t);
    return h.digest('hex');
}

function sha256File(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** The serve.set entry Node would send for a game file. */
function gameItem(file, sha256, { itemId = path.basename(file), contentKey = `ck-${sha256.slice(0, 12)}`, title = 'Test Game' } = {}) {
    return { itemId, contentKey, sha256, size: fs.statSync(file).size, absPath: file, kind: 'game', categoryId: 'snes', title,
        game: { emulator: 'retroarch', console: 'snes', fileName: path.basename(file) } };
}

/** Wait until device `d` lists `sha256` from `fromId` (online). */
function waitCatalog(d, sha256, fromId, timeoutMs = 20000) {
    return waitFor(async () => (await d.call('catalog.list')).some(e => e.sha256 === sha256 && e.sources.some(s => s.deviceId === fromId && s.online)), { timeoutMs, what: `${d.name} lists ${sha256.slice(0, 8)}` });
}

/** The newest event `name` on `d` matching `pred`, waiting for it. */
function waitEvent(d, name, pred = () => true, timeoutMs = 60000) {
    return waitFor(() => d.events.find(e => e.ev === name && pred(e.data))?.data, { timeoutMs, what: `${d.name} event ${name}` });
}

async function job(d, jobId) {
    return (await d.call('transfer.list')).find(j => j.jobId === jobId);
}

module.exports = { makeMesh, randomFile, sha256File, gameItem, waitCatalog, waitEvent, job, waitFor };
