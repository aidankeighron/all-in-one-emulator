// ui/lib/netd/client.js against a fake NDJSON netd (and the real binary when it is built): auth line first, `authed`
// wait, calls, error codes, interleaved events, wrong token, reconnect after a drop, timeouts, line cap, no token leaks.
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const crypto = require('node:crypto');
const util = require('node:util');
const { createClient, NetdError } = require('../ui/lib/netd/client');

const hex32 = () => crypto.randomBytes(32).toString('hex');

// A fake netd control socket. handler(msg, send) answers requests; `drop()` closes every open connection.
function fakeNetd(token, handler = (m, send) => send({ id: m.id, ok: true, result: { echo: m.method, params: m.params } })) {
    const conns = new Set();
    const seen = { connections: 0, authLines: [], requests: [], refuse: 0 };
    const server = net.createServer(sock => {
        seen.connections++;
        if (seen.refuse > 0) { seen.refuse--; sock.destroy(); return; }   // like netd's temporary block
        conns.add(sock);
        sock.on('close', () => conns.delete(sock));
        sock.on('error', () => {});
        sock.setEncoding('utf8');
        let buf = '';
        let authed = false;
        const send = obj => { if (!sock.destroyed) sock.write(`${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n`); };
        sock.on('data', d => {
            buf += d;
            let nl;
            while ((nl = buf.indexOf('\n')) !== -1) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                const msg = JSON.parse(line);
                if (!authed) {
                    seen.authLines.push(msg);
                    if (msg.auth !== token) { sock.destroy(); return; }
                    authed = true;
                    send({ event: 'authed', data: { version: '9.9.9' } });
                    continue;
                }
                seen.requests.push(msg);
                handler(msg, send, sock);
            }
        });
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
        port: server.address().port,
        seen,
        drop() { for (const c of conns) c.destroy(); },
        close() { for (const c of conns) c.destroy(); return new Promise(r => server.close(r)); }
    })));
}

test('constructor checks port and token', () => {
    assert.throws(() => createClient({ port: 0, token: hex32() }), /port/);
    assert.throws(() => createClient({ port: 1234, token: 'abc' }), /token/);
});

test('auth line first, waits for authed, calls resolve, errors carry netd codes', async () => {
    const token = hex32();
    const srv = await fakeNetd(token, (m, send) => {
        if (m.method === 'group.create') send({ id: m.id, ok: false, error: { code: 'already_in_group', message: 'already in a group' } });
        else send({ id: m.id, ok: true, result: { method: m.method, params: m.params } });
    });
    const c = createClient({ port: srv.port, token });
    try {
        assert.deepStrictEqual(await c.connect(), { version: '9.9.9' });
        assert.strictEqual(c.connected, true);
        assert.strictEqual(c.version, '9.9.9');
        assert.deepStrictEqual(srv.seen.authLines, [{ auth: token }]);
        assert.deepStrictEqual(await c.call('identity.get'), { method: 'identity.get', params: {} });
        assert.deepStrictEqual(await c.call('pair.start', { mode: 'qr' }), { method: 'pair.start', params: { mode: 'qr' } });
        await assert.rejects(c.call('group.create', { groupName: 'x' }), e => e instanceof NetdError && e.code === 'already_in_group');
        assert.ok(srv.seen.requests.every(r => typeof r.id === 'number' && typeof r.method === 'string'));
    } finally { c.close(); await srv.close(); }
});

test('a call before connect() connects first', async () => {
    const token = hex32();
    const srv = await fakeNetd(token);
    const c = createClient({ port: srv.port, token });
    try {
        const [a, b] = await Promise.all([c.call('a'), c.call('b')]);
        assert.strictEqual(a.echo, 'a');
        assert.strictEqual(b.echo, 'b');
        assert.strictEqual(srv.seen.connections, 1);
    } finally { c.close(); await srv.close(); }
});

test('events interleave with responses, out-of-order answers map by id', async () => {
    const token = hex32();
    const held = [];
    const srv = await fakeNetd(token, (m, send, sock) => {
        held.push(m);
        if (held.length < 2) return;
        // answer the second first, events in between, the first answer split over two writes with an event before it
        send({ event: 'pair.state', data: { phase: 'waiting' } });
        send({ id: held[1].id, ok: true, result: 2 });
        const last = JSON.stringify({ id: held[0].id, ok: true, result: 1 });
        sock.write(`${JSON.stringify({ event: 'group.changed', data: { members: [] } })}\n${last.slice(0, 5)}`);
        setTimeout(() => sock.write(`${last.slice(5)}\n`), 20);
    });
    const c = createClient({ port: srv.port, token });
    const states = [];
    const all = [];
    c.on('pair.state', d => states.push(d));
    const off = c.on('*', name => all.push(name));
    try {
        await c.connect();
        const p1 = c.call('one');
        const p2 = c.call('two');
        assert.strictEqual(await p2, 2);
        assert.strictEqual(await p1, 1);
        assert.deepStrictEqual(states, [{ phase: 'waiting' }]);
        assert.deepStrictEqual(all, ['pair.state', 'group.changed']);
        off();
    } finally { c.close(); await srv.close(); }
});

test('a line split over many TCP chunks is reassembled', async () => {
    const token = hex32();
    const srv = await fakeNetd(token, (m, send, sock) => {
        const line = `${JSON.stringify({ id: m.id, ok: true, result: { big: 'x'.repeat(200000) } })}\n`;
        let i = 0;
        const step = () => { if (i < line.length) { sock.write(line.slice(i, i + 7001)); i += 7001; setImmediate(step); } };
        step();
    });
    const c = createClient({ port: srv.port, token });
    try {
        const r = await c.call('big');
        assert.strictEqual(r.big.length, 200000);
    } finally { c.close(); await srv.close(); }
});

test('wrong token: auth_failed, no retry, token not in the error', async () => {
    const srv = await fakeNetd(hex32());
    const wrong = hex32();
    const c = createClient({ port: srv.port, token: wrong, reconnectMinMs: 10 });
    try {
        await assert.rejects(c.connect(), e => e.code === 'auth_failed' && !String(e.message).includes(wrong) && !String(e.stack).includes(wrong));
        await new Promise(r => setTimeout(r, 200));
        assert.strictEqual(srv.seen.connections, 1, 'a wrong token is not retried');
        await assert.rejects(c.call('x'), e => e.code === 'closed');
    } finally { c.close(); await srv.close(); }
});

test('drop after auth: in-flight call fails with disconnected, client reconnects, next call works', async () => {
    const token = hex32();
    let dropNext = true;
    const srv = await fakeNetd(token, (m, send, sock) => {
        if (dropNext) { dropNext = false; sock.destroy(); return; }
        send({ id: m.id, ok: true, result: 'ok' });
    });
    const c = createClient({ port: srv.port, token, reconnectMinMs: 20, reconnectMaxMs: 100 });
    const seen = [];
    c.on('disconnected', () => seen.push('disconnected'));
    c.on('connected', () => seen.push('connected'));
    try {
        await c.connect();
        await assert.rejects(c.call('pair.enterCode', { code: '1' }), e => e.code === 'disconnected');
        assert.strictEqual(await c.call('pair.status', {}, { timeoutMs: 3000 }), 'ok');
        assert.strictEqual(srv.seen.connections, 2);
        assert.deepStrictEqual(seen, ['connected', 'disconnected', 'connected']);
        // the dropped call was not resent
        assert.deepStrictEqual(srv.seen.requests.map(r => r.method), ['pair.enterCode', 'pair.status']);
    } finally { c.close(); await srv.close(); }
});

test('reconnect keeps trying while netd refuses (temporary block), then recovers', async () => {
    const token = hex32();
    const srv = await fakeNetd(token);
    const c = createClient({ port: srv.port, token, reconnectMinMs: 20, reconnectMaxMs: 40 });
    try {
        await c.connect();
        const gone = new Promise(r => c.on('disconnected', r));
        srv.seen.refuse = 3;
        srv.drop();
        await gone;
        assert.strictEqual((await c.call('x', {}, { timeoutMs: 3000 })).echo, 'x');
        assert.strictEqual(srv.seen.connections, 5, 'first + 3 refused + the good one');
        assert.strictEqual(srv.seen.authLines.filter(a => a.auth === token).length, 2);
    } finally { c.close(); await srv.close(); }
});

test('timeouts and close(): pending calls rejected, no reconnect after close', async () => {
    const token = hex32();
    const srv = await fakeNetd(token, () => { /* never answers */ });
    const c = createClient({ port: srv.port, token, reconnectMinMs: 10 });
    try {
        await c.connect();
        await assert.rejects(c.call('slow', {}, { timeoutMs: 80 }), e => e.code === 'timeout');
        const p = c.call('slow2', {}, { timeoutMs: 5000 });
        c.close();
        await assert.rejects(p, e => e.code === 'closed');
        await new Promise(r => setTimeout(r, 100));
        assert.strictEqual(srv.seen.connections, 1);
        await assert.rejects(c.call('after'), e => e.code === 'closed');
    } finally { c.close(); await srv.close(); }
});

test('a line over 1 MiB from netd drops the connection; a request over 1 MiB is refused locally', async () => {
    const token = hex32();
    let first = true;
    const srv = await fakeNetd(token, (m, send, sock) => {
        if (first) { first = false; sock.write('x'.repeat((1 << 20) + 10)); return; }
        send({ id: m.id, ok: true, result: 'fine' });
    });
    const c = createClient({ port: srv.port, token, reconnectMinMs: 20 });
    try {
        await c.connect();
        await assert.rejects(c.call('a'), e => e.code === 'disconnected');
        await assert.rejects(c.call('b', { blob: 'y'.repeat(1 << 20) }, { timeoutMs: 3000 }), e => e.code === 'too_large');
        assert.strictEqual(await c.call('c', {}, { timeoutMs: 3000 }), 'fine');
    } finally { c.close(); await srv.close(); }
});

test('the token is not visible through the client object', async () => {
    const token = hex32();
    const srv = await fakeNetd(token);
    const c = createClient({ port: srv.port, token });
    try {
        await c.connect();
        assert.ok(!util.inspect(c, { depth: 5, showHidden: true }).includes(token));
        assert.ok(!JSON.stringify(c).includes(token));
        assert.ok(!Object.values(c).some(v => v === token));
    } finally { c.close(); await srv.close(); }
});

test('real emu-netd: auth, authed version, calls, wrong token refused', async t => {
    const { netdOrSkip, tmpDir } = require('./netd-bin');
    const bin = netdOrSkip(t);
    if (!bin) return;
    const { spawn } = require('node:child_process');
    const path = require('node:path');
    const fs = require('node:fs');
    const root = tmpDir('netd-client');
    const token = hex32();
    const proc = spawn(bin, ['--config-dir', path.join(root, 'cfg'), '--name', 'Client test'], {
        stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, EMU_NETD_TEST_LAN_DIR: path.join(root, 'lan') }
    });
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d; });
    proc.stdin.write(`${JSON.stringify({ token, wrapKey: null })}\n`);
    try {
        const ready = await new Promise((resolve, reject) => {
            let out = '';
            proc.stdout.on('data', d => { out += d; const nl = out.indexOf('\n'); if (nl !== -1) resolve(JSON.parse(out.slice(0, nl))); });
            proc.on('exit', c => reject(new Error(`exited ${c}`)));
        });
        assert.strictEqual(ready.event, 'ready');
        const bad = createClient({ port: ready.port, token: hex32() });
        await assert.rejects(bad.connect(), e => e.code === 'auth_failed');
        const c = createClient({ port: ready.port, token });
        const { version } = await c.connect();
        assert.strictEqual(version, ready.version);
        const id = await c.call('identity.get');
        assert.strictEqual(id.deviceId, ready.deviceId);
        await assert.rejects(c.call('nope'), e => e.code === 'unknown_method');
        c.close();
        assert.ok(!stderr.includes(token), 'netd log has no token');
    } finally {
        proc.stdin.end();
        await new Promise(r => { if (proc.exitCode !== null) r(); else proc.once('exit', r); });
        fs.rmSync(root, { recursive: true, force: true });
    }
});
