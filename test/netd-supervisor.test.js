// ui/lib/netd/supervisor.js with an injected spawn (handshake on stdin, ready parse, backoff, binary missing, disabled,
// test LAN pass-through, stop/kill) and, when the binary is built, with the real emu-netd (wrap key, locked restart, no
// orphan after the parent Node process is killed).
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const sup = require('../ui/lib/netd/supervisor');
const { createSupervisor } = sup;

const hex32 = () => crypto.randomBytes(32).toString('hex');
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'netd-sup-')));
const delay = ms => new Promise(r => setTimeout(r, ms));

// A fake control socket that accepts exactly `token`.
function controlServer(token) {
    const server = net.createServer(sock => {
        sock.on('error', () => {});
        let buf = '';
        let authed = false;
        sock.setEncoding('utf8');
        sock.on('data', d => {
            buf += d;
            let nl;
            while ((nl = buf.indexOf('\n')) !== -1) {
                const msg = JSON.parse(buf.slice(0, nl));
                buf = buf.slice(nl + 1);
                if (!authed) {
                    if (msg.auth !== token) { sock.destroy(); return; }
                    authed = true;
                    sock.write(`${JSON.stringify({ event: 'authed', data: { version: '0.1.0' } })}\n`);
                    continue;
                }
                sock.write(`${JSON.stringify({ id: msg.id, ok: true, result: { method: msg.method } })}\n`);
            }
        });
    });
    return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

// Fake spawn. `behave(child, handshake)` decides what each child does after reading the handshake.
function fakeSpawn(behave) {
    const calls = [];
    const servers = [];
    function spawn(bin, args, options) {
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.pid = 40000 + calls.length;
        child.exitCode = null;
        child.signalCode = null;
        child.kills = [];
        child.exit = (code, signal = null) => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            child.exitCode = code; child.signalCode = signal;
            setImmediate(() => child.emit('exit', code, signal));
        };
        child.kill = sig => { child.kills.push(sig); if (sig === 'SIGKILL') child.exit(null, 'SIGKILL'); return true; };
        const rec = { bin, args, options, child, handshake: null, stdinEnded: false };
        calls.push(rec);
        let buf = '';
        child.stdin.on('data', d => {
            buf += d;
            const nl = buf.indexOf('\n');
            if (nl !== -1 && rec.handshake === null) {
                rec.handshake = JSON.parse(buf.slice(0, nl));
                rec.rawHandshake = buf.slice(0, nl);
                Promise.resolve(behave(child, rec.handshake, rec)).catch(() => {});
            }
        });
        child.stdin.on('end', () => { rec.stdinEnded = true; if (rec.exitOnEof !== false) child.exit(0); });
        child.stdin.resume();
        return child;
    }
    // Default good child: start a control server with the handshake token and print the ready line.
    async function ready(child, hs, extra = {}) {
        const srv = await controlServer(hs.token);
        servers.push(srv);
        child.on('exit', () => srv.close());
        child.stdout.write(`${JSON.stringify({ event: 'ready', port: srv.address().port, deviceId: 'dev1', locked: false, version: '0.1.0', ...extra })}\n`);
    }
    return { spawn, calls, ready, closeAll: () => servers.forEach(s => s.close()) };
}

function setup({ behave, env = {}, wrap, opts = {} } = {}) {
    const dir = tmp();
    const bin = path.join(dir, 'emu-netd');
    fs.writeFileSync(bin, '');
    const logs = [];
    const fk = fakeSpawn((child, hs, rec) => (behave ? behave(child, hs, rec, fk) : fk.ready(child, hs)));
    const s = createSupervisor({
        configDir: path.join(dir, 'cfg'), name: 'Test PC', env: { PATH: process.env.PATH, EMU_NETD_BIN: bin, ...env },
        spawn: fk.spawn, log: (level, msg) => logs.push(`${level} ${msg}`), secretWrap: wrap,
        backoff: [20, 40, 80], readyTimeoutMs: 1000, stopTimeoutMs: 200, ...opts
    });
    return { s, fk, logs, dir, bin, cleanup: async () => { await s.stop(); fk.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('pure helpers: binary names/candidates, env filter, ready parse, redact', () => {
    assert.strictEqual(sup.binaryName('win32'), 'emu-netd.exe');
    assert.strictEqual(sup.binaryName('linux'), 'emu-netd');
    assert.deepStrictEqual(sup.binaryCandidates({ env: { EMU_NETD_BIN: '/x/emu-netd' } }), { candidates: [path.resolve('/x/emu-netd')], fromEnv: true });
    const c = sup.binaryCandidates({ env: {}, platform: 'linux', resourcesPath: '/res', projectRoot: '/proj' });
    assert.deepStrictEqual(c, { candidates: ['/res/bin/emu-netd', '/proj/ui/bin/emu-netd'], fromEnv: false });
    assert.deepStrictEqual(sup.childEnv({ A: '1', EMU_NETD_TEST_LAN_DIR: '/lan' }, false), { A: '1' });
    assert.deepStrictEqual(sup.childEnv({ A: '1', EMU_NETD_TEST_LAN_DIR: '/lan' }, true), { A: '1', EMU_NETD_TEST_LAN_DIR: '/lan' });
    assert.deepStrictEqual(sup.parseReady('{"event":"ready","port":4000,"deviceId":"d","locked":true,"version":"1"}'), { port: 4000, deviceId: 'd', locked: true, version: '1' });
    assert.strictEqual(sup.parseReady('{"event":"ready","port":0}'), null);
    assert.strictEqual(sup.parseReady('hello'), null);
    const k = hex32();
    assert.ok(!sup.redact(`token ${k} here`).includes(k));
    assert.deepStrictEqual([0, 1, 4, 9].map(sup.backoffMs), [1000, 2000, 30000, 30000]);
});

test('handshake on stdin only: token + wrap key, nothing secret in args, env, status or logs', async () => {
    const key = hex32();
    const { s, fk, logs, cleanup } = setup({ wrap: { get: async () => ({ key, backend: 'gnome_libsecret' }) } });
    try {
        const info = await s.start();
        assert.deepStrictEqual(info, { port: info.port, deviceId: 'dev1', locked: false, version: '0.1.0' });
        assert.strictEqual(fk.calls.length, 1);
        const { args, options, handshake, rawHandshake } = fk.calls[0];
        assert.match(handshake.token, /^[0-9a-f]{64}$/);
        assert.strictEqual(handshake.wrapKey, key);
        assert.deepStrictEqual(Object.keys(handshake), ['token', 'wrapKey']);
        assert.deepStrictEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
        assert.ok(args.includes('--config-dir') && path.isAbsolute(args[args.indexOf('--config-dir') + 1]));
        assert.deepStrictEqual(args.slice(-2), ['--name', 'Test PC']);
        const blob = JSON.stringify({ args, env: options.env, status: s.status(), logs });
        assert.ok(!blob.includes(handshake.token) && !blob.includes(key));
        assert.ok(!rawHandshake.includes('\n'));
        const st = s.status();
        assert.strictEqual(st.state, 'running');
        assert.strictEqual(st.wrapBackend, 'gnome_libsecret');
        assert.strictEqual(st.wrapKeyGiven, true);
        assert.deepStrictEqual(await s.call('identity.get'), { method: 'identity.get' });
        // start() again is a no-op
        await s.start();
        assert.strictEqual(fk.calls.length, 1);
        // each spawn gets a new token
    } finally { await cleanup(); }
});

test('no secretWrap or a failing one -> wrapKey null, error kept without detail', async () => {
    const { s, fk, cleanup } = setup({ wrap: { get: async () => { throw new Error(`boom ${'ab'.repeat(32)}`); } } });
    try {
        await s.start();
        assert.strictEqual(fk.calls[0].handshake.wrapKey, null);
        assert.strictEqual(s.status().wrapError, 'unavailable');
    } finally { await cleanup(); }
    const b = setup({ wrap: { get: async () => ({ key: null, backend: 'basic_text' }) } });
    try {
        await b.s.start();
        assert.strictEqual(b.fk.calls[0].handshake.wrapKey, null);
        assert.strictEqual(b.s.status().wrapBackend, 'basic_text');
    } finally { await b.cleanup(); }
    const u = setup({ wrap: { get: async () => ({ key: null, backend: 'kwallet6', error: 'unreadable' }) } });
    try {
        await u.s.start();
        assert.strictEqual(u.fk.calls[0].handshake.wrapKey, null);
        assert.strictEqual(u.s.status().wrapError, 'unreadable');
    } finally { await u.cleanup(); }
});

test('EMU_NO_NETD=1: disabled, never spawns', async () => {
    const { s, fk, cleanup } = setup({ env: { EMU_NO_NETD: '1' } });
    try {
        assert.strictEqual(s.status().state, 'disabled');
        await assert.rejects(s.start(), e => e.code === 'netd_disabled');
        await assert.rejects(s.call('identity.get'), e => e.code === 'netd_disabled');
        assert.strictEqual(fk.calls.length, 0);
    } finally { await cleanup(); }
});

test('binary missing -> unavailable (missing), no spawn, no restart loop', async () => {
    const dir = tmp();
    const fk = fakeSpawn(() => {});
    const s = createSupervisor({ configDir: dir, env: { EMU_NETD_BIN: path.join(dir, 'nope') }, spawn: fk.spawn, log: () => {}, backoff: [10] });
    try {
        await assert.rejects(s.start(), e => e.code === 'netd_unavailable');
        assert.deepStrictEqual([s.status().state, s.status().unavailableReason], ['unavailable', 'missing']);
        await delay(60);
        assert.strictEqual(fk.calls.length, 0);
        // no EMU_NETD_BIN and nothing in resources/ui/bin either
        const s2 = createSupervisor({ configDir: dir, env: {}, resourcesPath: dir, projectRoot: dir, spawn: fk.spawn, log: () => {} });
        await assert.rejects(s2.start(), e => e.code === 'netd_unavailable');
        assert.strictEqual(s2.status().unavailableReason, 'missing');
    } finally { await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('EMU_NETD_TEST_LAN_DIR only reaches a binary named by EMU_NETD_BIN', async () => {
    const a = setup({ env: { EMU_NETD_TEST_LAN_DIR: '/tmp/lan-x' } });
    try {
        await a.s.start();
        assert.strictEqual(a.fk.calls[0].options.env.EMU_NETD_TEST_LAN_DIR, '/tmp/lan-x');
    } finally { await a.cleanup(); }
    // packaged-style lookup (resources/bin): stripped
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', sup.binaryName()), '');
    const logs = [];
    const fk = fakeSpawn((child, hs) => fk.ready(child, hs));
    const s = createSupervisor({ configDir: path.join(dir, 'cfg'), env: { EMU_NETD_TEST_LAN_DIR: '/tmp/lan-x' }, resourcesPath: dir, spawn: fk.spawn, log: (l, m) => logs.push(m) });
    try {
        await s.start();
        assert.strictEqual(fk.calls[0].bin, path.join(dir, 'bin', sup.binaryName()));
        assert.ok(!('EMU_NETD_TEST_LAN_DIR' in fk.calls[0].options.env));
        assert.ok(logs.some(m => /EMU_NETD_TEST_LAN_DIR ignored/.test(m)));
    } finally { await s.stop(); fk.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('unexpected exit after ready -> restart with backoff, new token each time, events forwarded', async () => {
    const { s, fk, cleanup } = setup();
    const states = [];
    s.on('state', st => states.push(st.state));
    try {
        await s.start();
        fk.calls[0].child.exit(1);
        await new Promise(r => s.on('ready', r));
        assert.strictEqual(fk.calls.length, 2);
        assert.notStrictEqual(fk.calls[0].handshake.token, fk.calls[1].handshake.token);
        assert.ok(states.includes('restarting'));
        assert.strictEqual(s.status().state, 'running');
        assert.strictEqual(s.status().restarts, 1);
        assert.deepStrictEqual(await s.call('group.state'), { method: 'group.state' });
    } finally { await cleanup(); }
});

test('exit code 2 before ready -> unavailable (start_failed), not retried', async () => {
    const { s, fk, cleanup } = setup({ behave: child => { child.stderr.write('emu-netd: EMU_NETD_TEST_LAN_DIR is not allowed in this build\n'); child.exit(2); } });
    try {
        await assert.rejects(s.start(), e => e.code === 'exited');
        assert.deepStrictEqual([s.status().state, s.status().unavailableReason], ['unavailable', 'start_failed']);
        await delay(100);
        assert.strictEqual(fk.calls.length, 1);
    } finally { await cleanup(); }
});

test('repeated failures before ready -> backoff, then unavailable (crashed); start() tries again', async () => {
    const { s, fk, logs, cleanup } = setup({ behave: child => child.exit(1), opts: { maxFailedStarts: 3 } });
    try {
        await assert.rejects(s.start(), e => e.code === 'exited');
        await new Promise(r => { const off = s.on('state', st => { if (st.state === 'unavailable') { off(); r(); } }); });
        assert.strictEqual(fk.calls.length, 3);
        assert.strictEqual(s.status().unavailableReason, 'crashed');
        await delay(150);
        assert.strictEqual(fk.calls.length, 3, 'gave up');
        await assert.rejects(s.start());
        assert.strictEqual(fk.calls.length, 4);
        assert.ok(logs.some(l => /exited before ready/.test(l)));
    } finally { await cleanup(); }
});

test('bad ready line or no ready in time -> killed and retried', async () => {
    let n = 0;
    const { s, fk, cleanup } = setup({ behave: (child, hs, rec, f) => { n++; if (n === 1) child.stdout.write('garbage\n'); else if (n === 2) { /* silent */ } else return f.ready(child, hs); }, opts: { readyTimeoutMs: 150 } });
    try {
        await assert.rejects(s.start(), e => e.code === 'bad_ready');
        assert.deepStrictEqual(fk.calls[0].child.kills, ['SIGKILL']);
        await new Promise(r => s.on('ready', r));
        assert.strictEqual(fk.calls.length, 3);
        assert.deepStrictEqual(fk.calls[1].child.kills, ['SIGKILL']);
    } finally { await cleanup(); }
});

test('stop(): stdin EOF first, SIGKILL only if it does not exit; no restart after stop', async () => {
    const { s, fk, cleanup } = setup();
    try {
        await s.start();
        await s.stop();
        assert.strictEqual(fk.calls[0].stdinEnded, true);
        assert.deepStrictEqual(fk.calls[0].child.kills, []);
        assert.strictEqual(s.status().state, 'stopped');
        await delay(80);
        assert.strictEqual(fk.calls.length, 1);
    } finally { await cleanup(); }
    const stubborn = setup({ behave: (child, hs, rec, f) => { rec.exitOnEof = false; return f.ready(child, hs); } });
    try {
        await stubborn.s.start();
        await stubborn.s.stop();
        assert.deepStrictEqual(stubborn.fk.calls[0].child.kills, ['SIGKILL']);
    } finally { await stubborn.cleanup(); }
});

test('stop() during start: the half-started child is stopped, state stopped', async () => {
    const { s, fk, cleanup } = setup({ behave: async (child, hs, rec, f) => { await delay(50); return f.ready(child, hs); } });
    try {
        const p = s.start().catch(e => e);
        await delay(10);
        await s.stop();
        const r = await p;
        assert.strictEqual(r.code, 'stopped');
        assert.strictEqual(fk.calls[0].stdinEnded, true);
        assert.strictEqual(s.status().state, 'stopped');
    } finally { await cleanup(); }
});

test('hasIdentity() follows <configDir>/identity/device.json', async () => {
    const dir = tmp();
    const s = createSupervisor({ configDir: dir, env: {}, log: () => {} });
    assert.strictEqual(s.hasIdentity(), false);
    fs.mkdirSync(path.join(dir, 'identity'));
    fs.writeFileSync(path.join(dir, 'identity', 'device.json'), '{}');
    assert.strictEqual(s.hasIdentity(), true);
    fs.rmSync(dir, { recursive: true, force: true });
});

// ---- real binary ----

test('real emu-netd: start, wrap key -> wrapped file, restart without key -> locked same id, stop leaves no process', async t => {
    const { netdOrSkip, tmpDir, netdProcsMatching, waitFor } = require('./netd-bin');
    const bin = netdOrSkip(t);
    if (!bin) return;
    const root = tmpDir('netd-sup-real');
    const cfg = path.join(root, 'cfg');
    const key = hex32();
    const logs = [];
    const mk = wrap => createSupervisor({
        configDir: cfg, name: 'Real test', env: { ...process.env, EMU_NETD_BIN: bin, EMU_NETD_TEST_LAN_DIR: path.join(root, 'lan') },
        secretWrap: { get: async () => wrap }, log: (l, m) => logs.push(m)
    });
    try {
        const s1 = mk({ key, backend: 'gnome_libsecret' });
        const r1 = await s1.start();
        assert.strictEqual(r1.locked, false);
        const id = await s1.call('identity.get');
        assert.strictEqual(id.wrapped, true);
        assert.strictEqual(id.keyFileMode, '0600');
        const raw = fs.readFileSync(path.join(cfg, 'identity', 'device.json'), 'utf8');
        assert.ok(!raw.includes('"secrets"'));
        const pid = s1.pid;
        await s1.stop();
        assert.strictEqual(s1.status().state, 'stopped');
        assert.throws(() => process.kill(pid, 0));

        const s2 = mk({ key: null, backend: 'kwallet6', error: 'unreadable' });
        const r2 = await s2.start();
        assert.strictEqual(r2.locked, true);
        assert.strictEqual(r2.deviceId, r1.deviceId, 'never a new identity');
        const id2 = await s2.call('identity.get');
        assert.strictEqual(id2.lockReason, 'wrapped');
        await assert.rejects(s2.call('group.create', { groupName: 'x' }), e => e.code === 'locked');
        await s2.stop();
        assert.strictEqual(fs.readFileSync(path.join(cfg, 'identity', 'device.json'), 'utf8'), raw, 'file untouched');

        // A crash (SIGKILL from outside) is restarted
        const s3 = mk({ key, backend: 'gnome_libsecret' });
        await s3.start();
        const before = s3.pid;
        const back = new Promise(r => s3.on('ready', r));
        process.kill(before, 'SIGKILL');
        await back;
        assert.notStrictEqual(s3.pid, before);
        assert.strictEqual((await s3.call('identity.get')).deviceId, r1.deviceId);
        await s3.stop();

        await waitFor(() => netdProcsMatching(root).length === 0, { what: 'no emu-netd left' });
        assert.ok(!logs.join('\n').includes(key), 'wrap key not logged');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('real emu-netd: parent Node killed hard -> emu-netd exits (no orphan)', async t => {
    const { netdOrSkip, tmpDir, netdProcsMatching, waitFor } = require('./netd-bin');
    const bin = netdOrSkip(t);
    if (!bin) return;
    if (process.platform !== 'linux') { t.skip('process check uses /proc'); return; }
    const { spawn } = require('node:child_process');
    const root = tmpDir('netd-orphan');
    const script = `
        const { createSupervisor } = require(${JSON.stringify(path.resolve(__dirname, '..', 'ui', 'lib', 'netd', 'supervisor.js'))});
        const s = createSupervisor({ configDir: ${JSON.stringify(path.join(root, 'cfg'))}, log: () => {},
            env: { ...process.env, EMU_NETD_BIN: ${JSON.stringify(bin)}, EMU_NETD_TEST_LAN_DIR: ${JSON.stringify(path.join(root, 'lan'))} } });
        s.start().then(r => console.log('READY ' + s.pid), e => { console.log('FAIL ' + e.code); process.exit(1); });
        setInterval(() => {}, 1000);`;
    const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
        const pid = await new Promise((resolve, reject) => {
            let out = '';
            parent.stdout.on('data', d => { out += d; const m = /READY (\d+)/.exec(out); if (m) resolve(Number(m[1])); if (/FAIL/.test(out)) reject(new Error(out)); });
            parent.on('exit', () => reject(new Error('parent exited early')));
        });
        assert.ok(netdProcsMatching(root).length === 1);
        parent.kill('SIGKILL');
        await waitFor(() => netdProcsMatching(root).length === 0, { timeoutMs: 5000, what: `emu-netd ${pid} to exit after its parent died` });
        // It now belongs to PID 1; give that a moment to reap the zombie so `pgrep emu-netd` is clean afterwards.
        await waitFor(() => !fs.existsSync(`/proc/${pid}`), { timeoutMs: 5000, what: 'reaped' }).catch(() => {});
    } finally {
        try { parent.kill('SIGKILL'); } catch { /* gone */ }
        fs.rmSync(root, { recursive: true, force: true });
    }
});
