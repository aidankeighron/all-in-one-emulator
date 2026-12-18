const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const keys = require('../ui/lib/keys');
const { createKeyVault } = require('../ui/lib/keyvault');
const { fakeProdKeys } = require('./keys-test-helpers');

function setup() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-'));
    const prod = fakeProdKeys();
    const exported = [];
    const devices = {
        status: async () => ({ running: true, group: { inGroup: true } }),
        vaultList: async () => [{ entryId: 'e1', type: 'prod.keys', label: 'prod.keys', size: 100 }],
        vaultSettings: async () => ({ askBeforeSending: false }),
        vaultAdd: async a => { exported.push(['add', a.type]); return { entryId: 'e2' }; },
        vaultExport: async (id, dest) => { assert.equal(path.dirname(dest), path.join(root, 'vault', 'tmp')); fs.writeFileSync(dest, prod.text); exported.push(['export', dest]); },
        vaultRequest: async () => ({ jobId: 'j1' }), vaultRemoteList: async () => ({ entries: [] }), vaultAnswer: async () => ({ ok: true })
    };
    const notes = [];
    const dataRoot = path.join(root, 'ryu');
    const kv = createKeyVault({ devices, keys, configDir: root, getDataRoot: () => dataRoot, statusFile: () => path.join(root, 'ks.json'), notify: m => notes.push(m), log: () => {}, waitMs: 2000 });
    return { kv, root, dataRoot, prod, exported, notes, devices };
}
const entry = { entryId: 'e1', type: 'prod.keys', label: 'prod.keys' };

test('status lists entries without files or values; add goes through the vault', async () => {
    const s = setup();
    const st = await s.kv.status();
    assert.equal(st.available, true);
    assert.deepEqual(Object.keys(st.entries[0]).sort(), ['addedAt', 'entryId', 'label', 'size', 'type', 'version'].sort());
    await s.kv.add({ type: 'prod.keys', label: 'x', absPath: '/x' });
    assert.deepEqual(s.exported.at(-1), ['add', 'prod.keys']);
});

test('keys that arrive on their own install only when none exist; the temp copy is always deleted', async () => {
    const s = setup();
    await s.kv.onEvent('vault.received', { entry, label: 'prod.keys', fromName: 'Laptop', auto: true, jobId: null });
    const dest = path.join(s.dataRoot, 'system', 'prod.keys');
    assert.equal(fs.readFileSync(dest, 'utf8'), s.prod.text);
    assert.match(s.notes.at(-1), /installed/);
    const before = fs.readFileSync(dest, 'utf8');
    const other = fakeProdKeys();
    fs.writeFileSync(dest, other.text);
    await s.kv.onEvent('vault.received', { entry, label: 'prod.keys', fromName: 'Laptop', auto: true, jobId: null });
    assert.equal(fs.readFileSync(dest, 'utf8'), other.text, 'existing keys were not replaced');
    assert.match(s.notes.at(-1), /already have keys/);
    assert.notEqual(before, other.text);
    assert.deepEqual(fs.readdirSync(path.join(s.root, 'vault', 'tmp')), []);
});

test('a request waits for the item, installs it (replacing, with a backup) and resolves', async () => {
    const s = setup();
    fs.mkdirSync(path.join(s.dataRoot, 'system'), { recursive: true });
    fs.writeFileSync(path.join(s.dataRoot, 'system', 'prod.keys'), fakeProdKeys().text);
    const p = s.kv.request('devB', 'e1');
    setTimeout(() => s.kv.onEvent('vault.received', { entry, label: 'prod.keys', jobId: 'j1', auto: false }), 20);
    const r = await p;
    assert.equal(r.installed, true);
    assert.equal(r.backedUp, true);
    assert.equal(fs.readFileSync(path.join(s.dataRoot, 'system', 'prod.keys'), 'utf8'), s.prod.text);
});

test('a refused request rejects with the other device\'s plain message', async () => {
    const s = setup();
    const p = s.kv.request('devB', 'e1');
    setTimeout(() => s.kv.onEvent('vault.failed', { jobId: 'j1', code: 'denied', message: 'Laptop said no.' }), 20);
    await assert.rejects(p, e => e.code === 'denied' && /said no/.test(e.message));
});

test('an item that arrives before request() returns is installed once, and request() still gets the result', async () => {
    const s = setup();
    s.kv = createKeyVault({ devices: { ...s.devices, vaultRequest: async () => { await s.kv.onEvent('vault.received', { entry, label: 'prod.keys', jobId: 'j1', auto: false }); return { jobId: 'j1' }; } },
        keys, configDir: s.root, getDataRoot: () => s.dataRoot, statusFile: () => path.join(s.root, 'ks.json'), notify: () => {}, log: () => {}, waitMs: 2000 });
    const r = await s.kv.request('devB', 'e1');
    assert.equal(r.installed, true);
    assert.equal(s.exported.filter(e => e[0] === 'export').length, 1, 'exported and installed once');
    await s.kv.onEvent('vault.received', { entry, label: 'prod.keys', jobId: 'j1', auto: false });   // a repeated event
    assert.equal(s.exported.filter(e => e[0] === 'export').length, 1);
});
