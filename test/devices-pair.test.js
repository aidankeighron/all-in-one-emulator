// End to end through the Node side (ui/lib/netd/supervisor.js + client.js) with three real emu-netd in test LAN mode,
// temp config dirs and one temp LAN dir (plans/round3/P1-s5-identity-pairing.md step 6): device 1 starts My devices;
// device 2 joins with the QR flow; device 3 shows a code, three wrong codes give it a new one; it joins with the right
// one; device 1 removes device 2. Captured logs hold no token, QR secret, code or SAS; no emu-netd is left afterwards.
// (The QUIC side - device 2 refused on emumenu/sync/1 after removal - needs an iroh client and is covered by the Rust
// e2e test `pairing_qr_and_code_remove_and_gating` in crates/emu-netd/tests/netd.rs.)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { netdOrSkip, tmpDir, netdProcsMatching, waitFor } = require('./netd-bin');
const { createSupervisor } = require('../ui/lib/netd/supervisor');

test('three devices: QR pairing, code pairing with wrong codes, removal (real emu-netd, test LAN)', { timeout: 120000 }, async t => {
    const bin = netdOrSkip(t);
    if (!bin) return;
    const root = tmpDir('devices-pair');
    const lan = path.join(root, 'lan');
    fs.mkdirSync(lan);
    const logs = [];
    const secrets = [];
    // Record each handshake token (to prove it never shows up in a log) without changing what is sent.
    const spawn = (b, args, o) => {
        const c = childProcess.spawn(b, args, o);
        const write = c.stdin.write.bind(c.stdin);
        c.stdin.write = (d, ...rest) => {
            try { secrets.push(JSON.parse(String(d)).token); } catch { /* not the handshake */ }
            c.stdin.write = write;
            return write(d, ...rest);
        };
        return c;
    };
    const env = { ...process.env, EMU_NETD_BIN: bin, EMU_NETD_TEST_LAN_DIR: lan };
    delete env.EMU_NO_NETD;
    const mk = (n, name) => {
        const s = createSupervisor({ configDir: path.join(root, `d${n}`), name, platform: 'linux', env, spawn, log: (l, m) => logs.push(`d${n} ${l} ${m}`) });
        const events = [];
        s.on('event', (ev, data) => events.push({ ev, data }));
        return { s, events, call: (m, p) => s.call(m, p) };
    };
    const d1 = mk(1, 'Desk PC');
    const d2 = mk(2, 'Living room PC');
    const d3 = mk(3, 'Laptop');
    const phase = (d, phases) => waitFor(async () => { const v = await d.call('pair.status'); return phases.includes(v.phase) && v; }, { timeoutMs: 15000, what: `phase ${phases}` });

    try {
        const [r1, r2, r3] = await Promise.all([d1.s.start(), d2.s.start(), d3.s.start()]);
        assert.ok(!r1.locked && !r2.locked && !r3.locked);

        // Device 1 starts My devices
        const st = await d1.call('group.create', { groupName: 'My devices' });
        assert.strictEqual(st.members.length, 1);
        await assert.rejects(d1.call('group.create', {}), e => e.code === 'already_in_group');

        // Flow A: device 2 shows a QR; the test reads qrText (test mode only) and device 1 "scans" it
        const v2 = await d2.call('pair.start', { mode: 'qr' });
        assert.strictEqual(v2.phase, 'waiting');
        assert.match(v2.qrSvg, /<svg/);
        const qrText = (await d2.call('pair.status')).qrText;
        assert.match(qrText, /^emumenu:pair\?v=1&/);
        secrets.push(new URLSearchParams(qrText.split('?')[1]).get('s'));
        await d1.call('pair.scan', { qrText });
        const a = await phase(d1, ['sas']);
        const n = await phase(d2, ['sas']);
        assert.strictEqual(a.sas, n.sas);
        assert.match(a.sas, /^\d{3} \d{3}$/);
        secrets.push(a.sas, a.sas.replace(' ', ''));
        assert.strictEqual(n.peer.name, 'Desk PC');
        await d2.call('pair.decide', { accept: true });
        await d1.call('pair.decide', { accept: true });
        await phase(d1, ['done']);
        await phase(d2, ['done']);
        const g1 = await d1.call('group.state');
        const g2 = await d2.call('group.state');
        assert.strictEqual(g1.members.length, 2);
        assert.strictEqual(g2.members.length, 2);
        assert.strictEqual(g1.groupId, g2.groupId);
        await waitFor(() => d1.events.some(e => e.ev === 'group.added' && e.data.device.deviceId === r2.deviceId), { what: 'group.added on device 1' });
        assert.ok(d2.events.some(e => e.ev === 'pair.state'), 'pair.state events reach the Node side');

        // Flow B: device 3 shows a code; device 1 picks it from the LAN list; three wrong codes -> new code
        const v3 = await d3.call('pair.start', { mode: 'code' });
        const code1 = v3.code;
        assert.match(code1, /^\d{8}$/);
        assert.strictEqual(v3.attemptsLeft, 3);
        secrets.push(code1);
        const list = await waitFor(async () => (await d1.call('pair.lanSessions')).find(x => x.deviceId === r3.deviceId), { what: 'device 3 on the LAN list' });
        assert.strictEqual(list.name, 'Laptop');
        const wrong = code1 === '00000000' ? '11111111' : '00000000';
        for (const left of [2, 1]) {
            await d1.call('pair.enterCode', { sessionId: list.sessionId, code: wrong });
            assert.strictEqual((await phase(d1, ['failed'])).message, 'Wrong code.');
            await waitFor(async () => (await d3.call('pair.status')).attemptsLeft === left, { what: `attemptsLeft ${left}` });
        }
        await d1.call('pair.enterCode', { sessionId: list.sessionId, code: wrong });
        await phase(d1, ['failed']);
        const v3b = await waitFor(async () => { const v = await d3.call('pair.status'); return v.code && v.code !== code1 && v; }, { what: 'a new code on device 3' });
        assert.strictEqual(v3b.attemptsLeft, 3, 'attempts reset with the new code');
        assert.strictEqual(v3b.phase, 'waiting');
        secrets.push(v3b.code);
        await d1.call('pair.enterCode', { sessionId: v3b.sessionId || list.sessionId, code: v3b.code });
        const a3 = await phase(d1, ['sas']);
        const n3 = await phase(d3, ['sas']);
        assert.strictEqual(a3.sas, n3.sas);
        secrets.push(a3.sas, a3.sas.replace(' ', ''));
        await d1.call('pair.decide', { accept: true });
        await d3.call('pair.decide', { accept: true });
        await phase(d1, ['done']);
        await phase(d3, ['done']);
        assert.strictEqual((await d1.call('group.state')).members.length, 3);
        assert.strictEqual((await d1.call('group.addedBy', { deviceId: r1.deviceId })).length, 2);

        // Device 1 removes device 2
        const after = await d1.call('group.remove', { deviceId: r2.deviceId });
        assert.ok(after.removed.includes(r2.deviceId));
        assert.strictEqual(after.members.length, 2);
        assert.ok(!after.members.some(m => m.deviceId === r2.deviceId));
        await waitFor(() => d1.events.some(e => e.ev === 'group.removed' && e.data.deviceId === r2.deviceId && e.data.me === false), { what: 'group.removed on device 1' });
        assert.ok((await d1.call('group.state')).removed.includes(r2.deviceId));
    } finally {
        await Promise.all([d1.s.stop(), d2.s.stop(), d3.s.stop()]);
        // Nothing secret in what the Node side logged (netd stderr included)
        const text = logs.join('\n');
        assert.ok(secrets.filter(Boolean).length >= 9, 'tokens, QR secret, codes and SAS were all collected');
        for (const s of secrets.filter(Boolean)) assert.ok(!text.includes(s), 'a token, QR secret, code or SAS reached the logs');
        await waitFor(() => netdProcsMatching(root).length === 0, { what: 'no emu-netd left' });
        fs.rmSync(root, { recursive: true, force: true });
    }
});
