const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const setup = require('../ui/lib/setup');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'setup-'));

test('installAppImage copies to the stable name, makes it executable and adds a menu entry', () => {
    const home = tmp(), from = path.join(tmp(), 'Emulator-Menu-1.3.1.AppImage');
    fs.writeFileSync(from, 'bytes');
    const r = setup.installAppImage({ from, home });
    assert.strictEqual(r.to, path.join(home, 'Applications', 'Emulator-Menu.AppImage'));
    assert.strictEqual(fs.readFileSync(r.to, 'utf8'), 'bytes');
    assert.ok(fs.statSync(r.to).mode & 0o100);
    assert.match(fs.readFileSync(r.desktop, 'utf8'), /Exec="[^"]*Emulator-Menu\.AppImage" %U/);
    assert.ok(fs.readFileSync(from));                       // the original stays
    assert.throws(() => setup.installAppImage({ from: path.join(home, 'nope') }), /not found/);
});

test('installAppImage run from the stable path does not copy onto itself', () => {
    const home = tmp(), to = setup.stableAppImagePath(home);
    fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, 'x');
    assert.strictEqual(setup.installAppImage({ from: to, home }).to, to);
    assert.strictEqual(fs.readFileSync(to, 'utf8'), 'x');
});

test('items: Linux AppImage not yet installed, missing roms folder, emulator to install', async () => {
    const home = tmp(), roms = path.join(tmp(), 'ROMs');
    const s = setup.createSetup({
        platform: 'linux', home, env: { APPIMAGE: path.join(home, 'Downloads', 'x.AppImage') }, getRomsDir: () => roms,
        emulators: async () => ({ flatpak: true, emulators: [{ id: 'dolphin', name: 'Dolphin', installed: false, description: 'Wii' }] })
    });
    const items = await s.items();
    const by = Object.fromEntries(items.map(i => [i.id, i]));
    assert.strictEqual(by.roms.state, 'todo');
    assert.strictEqual(by.flatpak.state, 'ok');
    assert.strictEqual(by['emulator:dolphin'].action.id, 'emulator');
    assert.strictEqual(by.appimage.state, 'todo');
    assert.strictEqual(by.vigem, undefined);
    s.run('roms');
    assert.ok(fs.existsSync(roms));
    assert.strictEqual((await s.items()).find(i => i.id === 'roms').state, 'ok');
});

test('items: Windows shows ViGEmBus with the official page, never an install', async () => {
    const s = setup.createSetup({ platform: 'win32', getRomsDir: () => os.tmpdir(), probeVigem: async () => false });
    const v = (await s.items()).find(i => i.id === 'vigem');
    assert.strictEqual(v.state, 'todo');
    assert.strictEqual(v.action.url, setup.VIGEM_URL);
    const ok = setup.createSetup({ platform: 'win32', getRomsDir: () => os.tmpdir(), probeVigem: async () => true });
    assert.strictEqual((await ok.items()).find(i => i.id === 'vigem').state, 'ok');
});

test('done flag and unknown steps', async () => {
    let done = false;
    const s = setup.createSetup({ platform: 'linux', env: {}, getRomsDir: () => os.tmpdir(), isDone: () => done, setDone: v => { done = v; } });
    assert.strictEqual((await s.status()).done, false);
    s.run('done');
    assert.strictEqual((await s.status()).done, true);
    assert.throws(() => s.run('rm-rf'), /Unknown/);
});

test('ffmpeg item: Windows todo with a download action, Linux info without, found ok', async () => {
    const mk = (platform, probe) => setup.createSetup({ platform, home: tmp(), env: {}, getRomsDir: () => tmp(), probeFfmpeg: probe, ffmpegHint: 'sudo apt install ffmpeg' });
    const get = async s => (await s.items()).find(i => i.id === 'ffmpeg');
    const win = await get(mk('win32', async () => ({ found: false })));
    assert.strictEqual(win.state, 'todo');
    assert.deepStrictEqual(win.action, { id: 'ffmpeg', label: 'Download' });
    const lin = await get(mk('linux', async () => ({ found: false })));
    assert.strictEqual(lin.state, 'info');
    assert.strictEqual(lin.action, null);
    assert.match(lin.detail, /apt install/);
    const ok = await get(mk('linux', async () => ({ found: true, version: '6.1' })));
    assert.strictEqual(ok.state, 'ok');
    assert.match(ok.detail, /6\.1/);
});

test('netd item (info only) appears when a probe is given: found is ok, missing is info with no action', async () => {
    const mk = found => setup.createSetup({ platform: 'linux', env: {}, getRomsDir: () => os.tmpdir(), probeNetd: async () => ({ found }) });
    const ok = (await mk(true).items()).find(i => i.id === 'netd');
    assert.strictEqual(ok.state, 'ok');
    const no = (await mk(false).items()).find(i => i.id === 'netd');
    assert.strictEqual(no.state, 'info');
    assert.strictEqual(no.action, null);
    assert.ok(!(await setup.createSetup({ platform: 'linux', env: {}, getRomsDir: () => os.tmpdir() }).items()).some(i => i.id === 'netd'));
});
