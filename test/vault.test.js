// S7 keys vault with real emu-netd x4 in test LAN mode (P3 step 3). Every "key" and "firmware" here is random bytes
// generated in a temp dir; nothing real is used. Covers: add (sealed at rest, dedup), request + export (identical
// bytes), firmware over several chunks, "Ask me before sending keys" (nothing moves until vault.answer allow; deny),
// auto-send to a newly paired device with a notice on both sides, a non-member and a removed device get nothing, the
// catalog never lists a vault item, leaving the group empties the vault, and no generated value in logs/events/results.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { netdOrSkip } = require('./netd-bin');
const { makeMesh, randomFile, sha256File, waitEvent, waitFor } = require('./netd-mesh');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function fakeProdKeys(file, secrets) {
    const names = ['header_key', ...Array.from({ length: 11 }, (_, i) => `key_area_key_application_${i.toString(16).padStart(2, '0')}`)];
    const lines = names.map(n => {
        const v = crypto.randomBytes(n === 'header_key' ? 32 : 16).toString('hex');
        secrets.push(v);
        return `${n} = ${v}`;
    });
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
}

function fakeTitleKeys(file, secrets) {
    const lines = Array.from({ length: 3 }, () => {
        const v = crypto.randomBytes(16).toString('hex');
        secrets.push(v);
        return `${crypto.randomBytes(16).toString('hex')} = ${v}`;
    });
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
}

async function pair(member, newDev) {
    const phase = (d, ph) => waitFor(async () => (await d.call('pair.status')).phase === ph, { timeoutMs: 15000, what: `${d.name} ${ph}` });
    const v = await newDev.call('pair.start', { mode: 'qr' });
    await member.call('pair.scan', { qrText: v.qrText });
    await phase(member, 'sas');
    await phase(newDev, 'sas');
    await newDev.call('pair.decide', { accept: true });
    await member.call('pair.decide', { accept: true });
    await phase(member, 'done');
    await phase(newDev, 'done');
}

const online = (d, id) => waitFor(async () => (await d.call('peers.list')).some(p => p.deviceId === id && p.online), { timeoutMs: 20000, what: `${d.name} sees ${id.slice(0, 6)} online` });

test('vault: request + export, firmware, ask before sending, auto-send to a new device, non-member/removed get nothing', { timeout: 240000 }, async t => {
    const bin = netdOrSkip(t);
    if (!bin) return;
    // A + B paired; C joins later (auto-send); S is a stranger with its own group.
    const mesh = await makeMesh(bin, 4, { prefix: 'netd-vault', pair: 2 });
    const [a, b, c, s] = mesh.devs;
    const secrets = [];
    const results = [];
    const call = async (d, m, p) => { const r = await d.call(m, p); results.push(r); return r; };
    try {
        const src = path.join(mesh.root, 'a-src');
        fs.mkdirSync(src);
        const prod = path.join(src, 'prod.keys');
        const title = path.join(src, 'title.keys');
        const fw = path.join(src, 'Firmware 19.0.1.zip');
        fakeProdKeys(prod, secrets);
        fakeTitleKeys(title, secrets);
        const fwSha = randomFile(fw, 3 * (1 << 20) + 5); // 4 chunks
        const fwBytes = fs.readFileSync(fw);
        secrets.push(fwBytes.subarray(1000, 1032).toString('hex'));

        // 1. A adds three items; adding the same content again returns the existing entry
        const ep = await call(a, 'vault.add', { type: 'prod.keys', label: 'Keys from my Switch', absPath: prod });
        assert.strictEqual(ep.sha256, sha256File(prod));
        assert.strictEqual(ep.size, fs.statSync(prod).size);
        assert.strictEqual(ep.from, 'local');
        assert.ok(!('file' in ep), 'no file name leaves netd');
        const again = await call(a, 'vault.add', { type: 'prod.keys', label: 'Again', absPath: prod });
        assert.strictEqual(again.id, ep.id);
        assert.strictEqual(again.existing, true);
        const et = await call(a, 'vault.add', { type: 'title.keys', label: 'Title keys', absPath: title });
        const ef = await call(a, 'vault.add', { type: 'firmware', label: 'Firmware 19.0.1', version: '19.0.1', absPath: fw });
        assert.strictEqual(ef.sha256, fwSha);
        assert.strictEqual((await a.call('vault.list')).length, 3);
        await assert.rejects(a.call('vault.add', { type: 'bios', label: 'x', absPath: prod }), e => e.code === 'bad_request');
        await assert.rejects(a.call('vault.add', { type: 'prod.keys', label: 'x', absPath: 'prod.keys' }), e => e.code === 'bad_request');
        await assert.rejects(a.call('vault.add', { type: 'prod.keys', label: 'x', absPath: path.join(src, 'missing.keys') }), e => e.code === 'not_found');
        // Sealed at rest: no plain content in the vault folder
        const aVault = path.join(mesh.root, 'd0', 'vault');
        for (const f of fs.readdirSync(aVault)) {
            const p = path.join(aVault, f);
            if (!fs.statSync(p).isFile()) continue;
            const raw = fs.readFileSync(p);
            const txt = raw.toString('latin1');
            for (const v of secrets) assert.ok(!txt.includes(v), `${f} holds no plain value`);
            assert.ok(!raw.includes(fwBytes.subarray(5000, 5064)), `${f} holds no plain firmware`);
            if (process.platform !== 'win32') assert.strictEqual(fs.statSync(p).mode & 0o777, 0o600, `${f} is 0600`);
        }

        // 2. The catalog never lists a vault item, and a vault file cannot be served over blob/1
        const vaultShas = [ep.sha256, et.sha256, ef.sha256];
        assert.ok((await a.call('catalog.mine')).items.every(i => !vaultShas.includes(i.sha256)));
        const emv = fs.readdirSync(aVault).find(f => f.endsWith('.emv'));
        const emvPath = path.join(aVault, emv);
        const served = await a.call('serve.set', { items: [{ itemId: 'x', contentKey: 'ck-x', sha256: sha256File(emvPath), size: fs.statSync(emvPath).size, absPath: emvPath, kind: 'game', categoryId: 'snes', title: 'x', game: { emulator: 'retroarch', console: 'snes', fileName: 'x.sfc' } }] });
        assert.strictEqual(served.served, 0);
        assert.strictEqual(served.skipped[0].reason, 'not allowed');

        // 3. B lists A's vault and requests prod.keys; export gives identical bytes
        await online(b, a.id);
        const offer = await call(b, 'vault.remoteList', { deviceId: a.id });
        assert.strictEqual(offer.deviceId, a.id);
        assert.deepStrictEqual(offer.entries.map(e => e.id).sort(), [ep.id, et.id, ef.id].sort());
        assert.ok(offer.entries.every(e => !('file' in e)));
        const r1 = await call(b, 'vault.request', { deviceId: a.id, entryId: ep.id });
        const got = await waitEvent(b, 'vault.received', d => d.jobId === r1.jobId, 30000);
        assert.strictEqual(got.from, a.id);
        assert.strictEqual(got.fromName, 'Desk PC');
        assert.strictEqual(got.type, 'prod.keys');
        assert.strictEqual(got.auto, false);
        const sent = await waitEvent(a, 'vault.sent', d => d.entryId === ep.id && d.to === b.id, 15000);
        assert.strictEqual(sent.toName, 'Laptop');
        assert.strictEqual(sent.auto, false);
        const bTmp = path.join(mesh.root, 'd1', 'vault', 'tmp');
        const dest = path.join(bTmp, 'prod.keys');
        const ex = await call(b, 'vault.export', { entryId: got.entryId, destAbs: dest });
        assert.strictEqual(ex.sha256, ep.sha256);
        assert.ok(fs.readFileSync(dest).equals(fs.readFileSync(prod)), 'exported bytes are identical');
        if (process.platform !== 'win32') assert.strictEqual(fs.statSync(dest).mode & 0o777, 0o600);
        await assert.rejects(b.call('vault.export', { entryId: got.entryId, destAbs: dest }), e => e.code === 'exists');
        await assert.rejects(b.call('vault.export', { entryId: got.entryId, destAbs: path.join(mesh.root, 'prod.keys') }), e => e.code === 'bad_path');
        await assert.rejects(b.call('vault.export', { entryId: got.entryId, destAbs: `${bTmp}/../x.keys` }), e => e.code === 'bad_request');
        await assert.rejects(b.call('vault.export', { entryId: got.entryId, destAbs: path.join(bTmp, '..', 'x.keys') }), e => e.code === 'bad_path');
        fs.rmSync(dest);

        // 4. Firmware (several chunks) with progress events
        const r2 = await call(b, 'vault.request', { deviceId: a.id, entryId: ef.id });
        const gotFw = await waitEvent(b, 'vault.received', d => d.jobId === r2.jobId, 60000);
        assert.ok(b.events.some(e => e.ev === 'vault.progress' && e.data.jobId === r2.jobId && e.data.state === 'receiving'));
        const fwDest = path.join(bTmp, 'fw.zip');
        await call(b, 'vault.export', { entryId: gotFw.entryId, destAbs: fwDest });
        assert.ok(fs.readFileSync(fwDest).equals(fwBytes));
        fs.rmSync(fwDest);
        const bList = await b.call('vault.list');
        assert.ok(bList.some(e => e.type === 'firmware' && e.from === a.id && e.version === '19.0.1'));

        // 5. Ask me before sending keys: nothing moves until A allows; a refusal fails the request
        assert.deepStrictEqual(await a.call('vault.settings', { askBeforeSending: true }), { askBeforeSending: true });
        const r3 = await call(b, 'vault.request', { deviceId: a.id, entryId: et.id });
        const ask = await waitEvent(a, 'vault.ask', d => d.entry.id === et.id, 15000);
        assert.strictEqual(ask.deviceId, b.id);
        assert.strictEqual(ask.name, 'Laptop');
        assert.strictEqual(ask.auto, false);
        assert.strictEqual((await a.call('vault.asks')).length, 1);
        await waitFor(async () => (await b.call('vault.jobs')).some(j => j.jobId === r3.jobId && j.state === 'waiting-approval'), { what: 'waiting-approval' });
        await sleep(1500);
        assert.ok(!b.events.some(e => e.ev === 'vault.received' && e.data.jobId === r3.jobId), 'nothing received before the answer');
        assert.ok(!(await b.call('vault.list')).some(e => e.type === 'title.keys'));
        await a.call('vault.answer', { requestId: ask.requestId, allow: true });
        await waitEvent(b, 'vault.received', d => d.jobId === r3.jobId, 30000);
        await waitEvent(a, 'vault.askClosed', d => d.requestId === ask.requestId && d.outcome === 'allowed');
        const r4 = await call(b, 'vault.request', { deviceId: a.id, entryId: ep.id });
        const ask2 = await waitEvent(a, 'vault.ask', d => d.requestId !== ask.requestId, 15000);
        await a.call('vault.answer', { requestId: ask2.requestId, allow: false });
        const failed = await waitEvent(b, 'vault.failed', d => d.jobId === r4.jobId, 15000);
        assert.strictEqual(failed.code, 'denied');
        await assert.rejects(a.call('vault.answer', { requestId: ask2.requestId, allow: true }), e => e.code === 'not_found');
        await a.call('vault.settings', { askBeforeSending: false });

        // 6. A newly paired device gets A's keys by itself (not firmware); both sides are told
        // (B holds the same keys by now, so A or B delivers each item; the other is told the receiver has it.)
        await pair(a, c);
        const autoProd = await waitEvent(c, 'vault.received', d => d.auto && d.type === 'prod.keys', 30000);
        await waitEvent(c, 'vault.received', d => d.auto && d.type === 'title.keys', 30000);
        assert.ok([a.id, b.id].includes(autoProd.from));
        const holder = autoProd.from === a.id ? a : b;
        await waitEvent(holder, 'vault.sent', d => d.auto && d.to === c.id && d.type === 'prod.keys', 30000);
        assert.ok(!c.events.some(e => e.ev === 'vault.received' && e.data.auto && e.data.type === 'firmware'), 'firmware is never sent by itself');
        const cList = await c.call('vault.list');
        assert.deepStrictEqual(cList.map(e => e.type).sort(), ['prod.keys', 'title.keys']);
        assert.ok(!b.events.some(e => e.ev === 'vault.received' && e.data.auto), 'a device already in the group is not sent keys by itself');
        const cDest = path.join(mesh.root, 'd2', 'vault', 'tmp', 'prod.keys');
        await c.call('vault.export', { entryId: cList.find(e => e.type === 'prod.keys').id, destAbs: cDest });
        assert.ok(fs.readFileSync(cDest).equals(fs.readFileSync(prod)));

        // 7. A stranger (its own group) gets nothing and no list
        await s.call('group.create', { groupName: 'Other' });
        await assert.rejects(s.call('vault.remoteList', { deviceId: a.id }), e => e.code === 'not_member');
        await assert.rejects(s.call('vault.request', { deviceId: a.id, entryId: ep.id }), e => e.code === 'not_member');
        assert.ok(!a.events.some(e => e.ev === 'vault.sent' && e.data.to === s.id));

        // 8. A removed device gets nothing: A refuses it on vault/1 even if it still thinks it is a member
        await a.call('group.remove', { deviceId: c.id });
        await waitFor(async () => !(await a.call('peers.list')).some(p => p.deviceId === c.id), { what: 'A forgets C' });
        const sentToC = a.events.filter(e => e.ev === 'vault.sent' && e.data.to === c.id).length;
        await assert.rejects(c.call('vault.remoteList', { deviceId: a.id }), e => ['not_member', 'offline'].includes(e.code));
        let req;
        try { req = await c.call('vault.request', { deviceId: a.id, entryId: ef.id }); } catch (e) { assert.strictEqual(e.code, 'not_member'); }
        if (req) {
            const f = await waitEvent(c, 'vault.failed', d => d.jobId === req.jobId, 20000);
            assert.ok(['not-member', 'offline'].includes(f.code), f.code);
        }
        assert.strictEqual(a.events.filter(e => e.ev === 'vault.sent' && e.data.to === c.id).length, sentToC);
        assert.ok(!(await c.call('vault.list')).some(e => e.type === 'firmware'));

        // 9. Leaving the group empties the vault
        await c.call('group.leave', {});
        assert.ok(!fs.existsSync(path.join(mesh.root, 'd2', 'vault')), 'vault folder removed');
        assert.deepStrictEqual(await c.call('vault.list'), []);

        // 10. No generated value anywhere: netd logs, events, results
        const blob = [mesh.logs.join('\n'), ...mesh.devs.map(d => JSON.stringify(d.events)), JSON.stringify(results)].join('\n');
        for (const v of secrets) assert.ok(!blob.includes(v), 'a generated key value leaked');
        assert.ok(blob.includes('vault.sent') || mesh.devs.some(d => d.events.length), 'events were captured');
    } finally {
        await mesh.stop();
    }
});
