const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const yazl = require('yazl');
const keys = require('../ui/lib/keys');
const validate = require('../ui/lib/validate');
const { fakeProdKeys, fakeTitleKeys, hex } = require('./keys-test-helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'keys-'));
function zipOf(file, entries) {
    return new Promise((resolve, reject) => {
        const z = new yazl.ZipFile();
        for (const [name, data] of entries) z.addBuffer(Buffer.from(data), name);
        z.outputStream.pipe(fs.createWriteStream(file)).on('close', resolve).on('error', reject);
        z.end();
    });
}

test('installing keys: written 0600, an existing different file is backed up, a bad file is refused', async () => {
    const root = tmp(), src = tmp();
    const good = fakeProdKeys();
    fs.writeFileSync(path.join(src, 'prod.keys'), good.text);
    let r = await keys.installKeys({ dataRoot: root, source: path.join(src, 'prod.keys'), type: 'prod' });
    assert.equal(r.backedUp, false);
    const dest = path.join(root, 'system', 'prod.keys');
    assert.equal(fs.readFileSync(dest, 'utf8'), good.text);
    if (process.platform !== 'win32') assert.equal(fs.statSync(dest).mode & 0o777, 0o600);
    const other = fakeProdKeys();
    fs.writeFileSync(path.join(src, 'prod2.keys'), other.text);
    r = await keys.installKeys({ dataRoot: root, source: path.join(src, 'prod2.keys'), type: 'prod' });
    assert.equal(r.backedUp, true);
    assert.equal(fs.readFileSync(dest + '.emulator-menu.bak', 'utf8'), good.text);
    // same file again: no new backup churn
    r = await keys.installKeys({ dataRoot: root, source: path.join(src, 'prod2.keys'), type: 'prod' });
    assert.equal(r.backedUp, false);
    fs.writeFileSync(path.join(src, 'bad.keys'), fakeProdKeys({ header: false }).text);
    await assert.rejects(keys.installKeys({ dataRoot: root, source: path.join(src, 'bad.keys'), type: 'prod' }), e => e.code === 'incomplete' && !e.message.includes(good.values[0]));
    assert.equal(fs.readFileSync(dest, 'utf8'), other.text, 'the installed file was not replaced by a bad one');
    fs.writeFileSync(path.join(src, 'title.keys'), fakeTitleKeys().text);
    await keys.installKeys({ dataRoot: root, source: path.join(src, 'title.keys'), type: 'title' });
    assert.ok(fs.existsSync(path.join(root, 'system', 'title.keys')));
});

test('after installing prod.keys the validation check stops saying MISSING_KEYS', async () => {
    const root = tmp();
    const v = new validate.RomValidator ? new validate.RomValidator() : null;
    const checker = v || validate.defaultValidator;
    const before = await (checker.checkSwitchKeys ? checker.checkSwitchKeys({ ryujinxDataRoot: root }) : { present: false });
    assert.equal(before.present, false);
    const src = tmp();
    fs.writeFileSync(path.join(src, 'prod.keys'), fakeProdKeys().text);
    await keys.installKeys({ dataRoot: root, source: path.join(src, 'prod.keys'), type: 'prod' });
    const after = await checker.checkSwitchKeys({ ryujinxDataRoot: root });
    assert.equal(after.present, true);
});

test('firmware zip: NCAs land in registered/<id>.nca/00, .cnmt is stripped, the old registered is kept once', async () => {
    const root = tmp(), src = tmp();
    const a = hex(16), b = hex(16), c = hex(16), d = hex(16);
    const zip = path.join(src, 'Firmware 18.1.0.zip');
    await zipOf(zip, [[`${a}.nca`, 'AAAA'], [`${b}.nca`, 'BBBB'], [`${c}.nca`, 'CCCC'], [`${d}.cnmt.nca`, 'DDDD'], [`${hex(16)}.nca/00`, 'EEEE'], ['readme.txt', 'x']]);
    const reg = path.join(root, 'bis', 'system', 'Contents', 'registered');
    fs.mkdirSync(path.join(reg, 'old.nca'), { recursive: true });
    fs.writeFileSync(path.join(reg, 'old.nca', '00'), 'old');
    const statusFile = path.join(root, 'keys-status.json');
    const r = await keys.installFirmware({ dataRoot: root, source: zip, label: '18.1.0', statusFile });
    assert.equal(r.ncaCount, 5);
    assert.equal(fs.readFileSync(path.join(reg, `${a}.nca`, '00'), 'utf8'), 'AAAA');
    assert.equal(fs.readFileSync(path.join(reg, `${d}.nca`, '00'), 'utf8'), 'DDDD', '.cnmt removed from the name');
    assert.ok(!fs.existsSync(path.join(reg, 'old.nca')));
    assert.equal(fs.readFileSync(path.join(root, 'bis', 'system', 'Contents', 'registered.emulator-menu.bak', 'old.nca', '00'), 'utf8'), 'old');
    assert.ok(!fs.existsSync(path.join(root, 'bis', 'system', 'Contents', 'temp')));
    assert.deepEqual(keys.firmwareStatus(root), { present: true, ncaCount: 5 });
    const st = await keys.status({ dataRoot: root, statusFile });
    assert.equal(st.firmware.version, '18.1.0');
    assert.equal(st.firmware.versionSource, 'label');
    assert.ok(st.messages.some(m => m.id === 'no_keys'));
});

test('firmware: unsafe entries, no NCAs, and a running game are refused and leave nothing behind', async () => {
    const root = tmp(), src = tmp();
    // yazl refuses to write such names, so the entry list a hostile zip could hold is checked directly
    for (const name of ['../evil.nca', 'a/../../evil.nca', '/abs.nca', 'C:evil.nca', 'x\\y.nca', `${hex(16)}.nca/../../z.nca`]) {
        assert.throws(() => keys.collectNca([{ name, size: 1 }]), e => e.code === 'unsafe_entry', name);
    }
    assert.equal(keys.collectNca([{ name: 'ok/readme.txt', size: 1 }]).length, 0);
    const none = path.join(src, 'none.zip');
    await zipOf(none, [['a.txt', 'x']]);
    await assert.rejects(keys.installFirmware({ dataRoot: root, source: none }), e => e.code === 'no_firmware');
    await assert.rejects(keys.installFirmware({ dataRoot: root, source: none, isGameRunning: () => true }), e => e.code === 'game_running');
    assert.ok(!fs.existsSync(path.join(root, 'bis', 'system', 'Contents', 'temp')));
    assert.ok(!fs.existsSync(path.join(root, 'bis', 'system', 'Contents', 'registered')));
});

test('firmware from a folder, and scan finds keys, firmware zips and firmware folders without values', async () => {
    const root = tmp(), src = tmp();
    const id = hex(16);
    fs.mkdirSync(path.join(src, 'fw'));
    fs.writeFileSync(path.join(src, 'fw', `${id}.nca`), 'N');
    const prod = fakeProdKeys();
    fs.writeFileSync(path.join(src, 'prod.keys'), prod.text);
    fs.writeFileSync(path.join(src, 'notes.txt'), 'x');
    await zipOf(path.join(src, 'fw.zip'), [[`${hex(16)}.nca`, 'z']]);
    const found = await keys.scan(src);
    const names = found.map(f => `${f.kind}:${f.name}`).sort();
    assert.deepEqual(names, ['firmware:fw', 'firmware:fw.zip', 'prod:prod.keys']);
    assert.ok(!JSON.stringify(found).includes(prod.values[0]));
    await keys.installFirmware({ dataRoot: root, source: path.join(src, 'fw') });
    assert.equal(fs.readFileSync(path.join(root, 'bis', 'system', 'Contents', 'registered', `${id}.nca`, '00'), 'utf8'), 'N');
});

test('firmware: if putting the new firmware in place fails, the old firmware is put back', async () => {
    const root = tmp(), src = tmp();
    const zip = path.join(src, 'fw.zip');
    await zipOf(zip, [[`${hex(16)}.nca`, 'NEW']]);
    const reg = path.join(root, 'bis', 'system', 'Contents', 'registered');
    fs.mkdirSync(path.join(reg, 'old.nca'), { recursive: true });
    fs.writeFileSync(path.join(reg, 'old.nca', '00'), 'old');
    const real = fs.renameSync;
    fs.renameSync = (a, b) => { if (path.basename(a) === 'temp') throw Object.assign(new Error('EBUSY: file in use'), { code: 'EBUSY' }); return real(a, b); };
    try {
        await assert.rejects(keys.installFirmware({ dataRoot: root, source: zip }), e => e.code === 'swap_failed');
    } finally { fs.renameSync = real; }
    assert.equal(fs.readFileSync(path.join(reg, 'old.nca', '00'), 'utf8'), 'old', 'the old firmware is back');
    assert.ok(!fs.existsSync(path.join(root, 'bis', 'system', 'Contents', 'temp')));
});
