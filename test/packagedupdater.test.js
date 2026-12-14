const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { createPackagedUpdater, detectKind, plainNotes } = require('../ui/lib/packagedupdater');

// A stand-in for electron-updater's autoUpdater: answers checks with `latest`, downloads when finish() is called
function fakeAutoUpdater({ current = '1.3.1', latest = '1.4.0', notes = '<p>New <b>stuff</b></p>', failCheck = null } = {}) {
    const au = new EventEmitter();
    au.checks = 0;
    au.downloads = [];
    au.latest = latest;
    au.checkForUpdates = async () => {
        au.checks++;
        au.emit('checking-for-update');
        if (failCheck) { const e = new Error(failCheck); au.emit('error', e); throw e; }
        const info = { version: au.latest, releaseNotes: notes, releaseDate: '2026-12-01T00:00:00Z' };
        const isUpdateAvailable = au.latest !== current;
        au.emit(isUpdateAvailable ? 'update-available' : 'update-not-available', info);
        return { updateInfo: info, isUpdateAvailable };
    };
    au.downloadUpdate = token => new Promise((resolve, reject) => {
        const d = {
            token,
            progress: percent => au.emit('download-progress', { percent, transferred: percent * 10, total: 1000, bytesPerSecond: 50 }),
            finish: () => { au.emit('update-downloaded', { version: au.latest }); resolve(['/tmp/x']); }
        };
        token.onCancel = () => reject(new Error('cancelled'));
        au.downloads.push(d);
    });
    return au;
}
class Token { constructor() { this.cancelled = false; } cancel() { this.cancelled = true; if (this.onCancel) this.onCancel(); } }
const tick = () => new Promise(r => setImmediate(r));

function make(opts = {}) {
    const au = opts.au || fakeAutoUpdater(opts);
    let busy = false;
    const installs = [];
    const copies = [];
    const up = createPackagedUpdater({
        autoUpdater: au, kind: 'nsis', currentVersion: '1.3.1', CancellationToken: Token,
        isBusy: () => busy, quitAndInstall: async () => { installs.push(true); },
        copyFile: (a, b) => copies.push([a, b]), exists: () => true, ...opts.extra
    });
    return { au, up, installs, copies, setBusy: v => { busy = v; } };
}

test('detectKind tells the five kinds apart', () => {
    assert.strictEqual(detectKind({ env: { PORTABLE_EXECUTABLE_DIR: 'C:\\x' }, isPackaged: true, platform: 'win32' }), 'portable');
    assert.strictEqual(detectKind({ env: { APPIMAGE: '/home/a/Applications/Emulator-Menu.AppImage' }, isPackaged: true, platform: 'linux' }), 'appimage');
    assert.strictEqual(detectKind({ env: {}, isPackaged: true, platform: 'win32' }), 'nsis');
    assert.strictEqual(detectKind({ env: {}, isPackaged: true, platform: 'linux' }), 'dev');
    assert.strictEqual(detectKind({ env: {}, isPackaged: false, root: '/r', exists: f => f === '/r/.git' }), 'git');
    assert.strictEqual(detectKind({ env: {}, isPackaged: false, root: '/r', exists: () => false }), 'dev');
});

test('the autoUpdater is set so it never downloads or installs on its own', () => {
    const { au } = make();
    assert.strictEqual(au.autoDownload, false);
    assert.strictEqual(au.autoInstallOnAppQuit, false);
    assert.strictEqual(au.allowPrerelease, false);
    assert.strictEqual(au.allowDowngrade, false);
});

test('check reports the new version, its notes and Release page, then downloads in the background', async () => {
    const { au, up } = make();
    const st = await up.check();
    assert.strictEqual(st.supported, true);
    assert.strictEqual(st.kind, 'nsis');
    assert.strictEqual(st.current, '1.3.1');
    assert.strictEqual(st.available, true);
    assert.strictEqual(st.latest, '1.4.0');
    assert.strictEqual(st.notes, 'New stuff');
    assert.strictEqual(st.behind, 1);
    assert.strictEqual(st.releaseUrl, 'https://github.com/aidankeighron/all-in-one-emulator/releases/tag/v1.4.0');
    assert.strictEqual(au.downloads.length, 1, 'download started by itself');
    assert.strictEqual(up.status().phase, 'downloading');
    au.downloads[0].progress(42.37);
    assert.deepStrictEqual(up.status().progress, { percent: 42.4, transferred: 423.7, total: 1000, bytesPerSecond: 50 });
    au.downloads[0].finish();
    await tick();
    const done = up.status();
    assert.strictEqual(done.phase, 'downloaded');
    assert.strictEqual(done.canInstall, true);
    assert.strictEqual(done.progress.percent, 100);
});

test('up to date: nothing available, nothing downloaded', async () => {
    const { au, up } = make({ latest: '1.3.1' });
    const st = await up.check();
    assert.strictEqual(st.available, false);
    assert.strictEqual(st.phase, 'up-to-date');
    assert.strictEqual(st.checked, true);
    assert.strictEqual(au.downloads.length, 0);
});

test('a failed check is reported, not thrown', async () => {
    const { up } = make({ failCheck: 'net::ERR_INTERNET_DISCONNECTED' });
    const st = await up.check();
    assert.strictEqual(st.phase, 'error');
    assert.match(st.error, /DISCONNECTED/);
});

test('two checks at once ask GitHub once', async () => {
    const { au, up } = make({ latest: '1.3.1' });
    await Promise.all([up.check(), up.check()]);
    assert.strictEqual(au.checks, 1);
});

test('no download while a game runs; stopped when a game starts, taken up again after it', async () => {
    const { au, up, setBusy } = make();
    setBusy(true);
    let st = await up.check();
    assert.strictEqual(au.downloads.length, 0, 'not started during a game');
    assert.strictEqual(st.pausedForGame, true);
    await assert.rejects(up.download(), { code: 'BUSY' });
    setBusy(false);
    up.tick();
    assert.strictEqual(au.downloads.length, 1, 'started once the game ended');
    const running = up.download();     // the same download
    setBusy(true);
    up.tick();
    assert.strictEqual(au.downloads[0].token.cancelled, true);
    await assert.rejects(running, { code: 'PAUSED' });
    st = up.status();
    assert.strictEqual(st.phase, 'available');
    assert.strictEqual(st.pausedForGame, true);
    assert.strictEqual(st.error, undefined, 'a pause is not an error');
    setBusy(false);
    await up.check();      // the next check takes it up again
    assert.strictEqual(au.downloads.length, 2);
});

test('pause() stops a running download (called as a game launches)', async () => {
    const { au, up } = make();
    await up.check();
    assert.strictEqual(up.pause(), true);
    assert.strictEqual(au.downloads[0].token.cancelled, true);
    await tick();
    assert.strictEqual(up.status().phase, 'available');
    assert.strictEqual(up.pause(), false);
});

test('install only after the download, never during a game, and calls quitAndInstall', async () => {
    const { au, up, installs, setBusy } = make();
    await assert.rejects(up.install(), { code: 'NOT_READY' });
    await up.check();
    await assert.rejects(up.install(), /still downloading/);
    au.downloads[0].finish();
    await tick();
    setBusy(true);
    await assert.rejects(up.install(), { code: 'BUSY' });
    assert.strictEqual(installs.length, 0);
    setBusy(false);
    const r = await up.install();
    assert.deepStrictEqual(r, { installing: true, version: '1.4.0', previous: null });
    assert.strictEqual(installs.length, 1);
    assert.strictEqual(up.status().phase, 'installing');
});

test('AppImage: the current file is copied to .previous before the install', async () => {
    const file = '/home/a/Applications/Emulator-Menu.AppImage';
    const order = [];
    const au = fakeAutoUpdater();
    const up = createPackagedUpdater({
        autoUpdater: au, kind: 'appimage', currentVersion: '1.3.1', CancellationToken: Token, env: { APPIMAGE: file }, exists: () => true,
        copyFile: (a, b) => order.push(['copy', a, b]), quitAndInstall: async () => order.push(['install'])
    });
    await up.check();
    au.downloads[0].finish();
    await tick();
    const r = await up.install();
    assert.strictEqual(r.previous, `${file}.previous`);
    assert.deepStrictEqual(order, [['copy', file, `${file}.previous`], ['install']]);
});

test('AppImage: a missing AppImage file is refused before anything is touched', async () => {
    const au = fakeAutoUpdater();
    let installed = false;
    const up = createPackagedUpdater({ autoUpdater: au, kind: 'appimage', currentVersion: '1.3.1', CancellationToken: Token, env: {}, quitAndInstall: async () => { installed = true; } });
    await up.check();
    au.downloads[0].finish();
    await tick();
    await assert.rejects(up.install(), { code: 'NO_APPIMAGE' });
    assert.strictEqual(installed, false);
});

test('appimage-filename-updated is passed on (kiosk launcher follows the new file)', () => {
    const moved = [];
    const au = fakeAutoUpdater();
    createPackagedUpdater({ autoUpdater: au, kind: 'appimage', CancellationToken: Token, onAppImageMoved: f => moved.push(f) });
    au.emit('appimage-filename-updated', '/x/Emulator-Menu-1.4.0.AppImage');
    assert.deepStrictEqual(moved, ['/x/Emulator-Menu-1.4.0.AppImage']);
});

test('portable: reports the new version with its Release page, never downloads or installs', async () => {
    const au = fakeAutoUpdater();
    let installed = false;
    const up = createPackagedUpdater({ autoUpdater: au, kind: 'portable', currentVersion: '1.3.1', CancellationToken: Token, quitAndInstall: async () => { installed = true; } });
    const st = await up.check();
    assert.strictEqual(st.available, true);
    assert.strictEqual(st.canDownload, false);
    assert.strictEqual(st.canInstall, false);
    assert.match(st.releaseUrl, /releases\/tag\/v1\.4\.0$/);
    up.tick();
    assert.strictEqual(au.downloads.length, 0);
    await assert.rejects(up.download(), { code: 'UNSUPPORTED' });
    await assert.rejects(up.install(), { code: 'UNSUPPORTED' });
    assert.strictEqual(au.downloads.length, 0);
    assert.strictEqual(installed, false);
});

test('git and dev kinds are not supported here', async () => {
    for (const kind of ['git', 'dev']) {
        const up = createPackagedUpdater({ kind, currentVersion: '1.3.1' });
        const st = await up.check();
        assert.strictEqual(st.supported, false);
        assert.strictEqual(st.kind, kind);
        assert.ok(st.reason);
    }
});

test('a newer Release than the downloaded one is downloaded instead', async () => {
    const { au, up } = make();
    await up.check();
    au.downloads[0].finish();
    await tick();
    au.latest = '1.4.1';
    await up.check();
    assert.strictEqual(au.downloads.length, 2);
    assert.strictEqual(up.status().latest, '1.4.1');
});

test('plainNotes turns HTML and note lists into text', () => {
    assert.strictEqual(plainNotes('<h2>Fixes</h2><ul><li>A &amp; B</li><li>C</li></ul>'), 'Fixes\n- A & B\n- C');
    assert.strictEqual(plainNotes([{ version: '1.4.0', note: '<p>x</p>' }]), '1.4.0\nx');
    assert.strictEqual(plainNotes(null), '');
});

test('a download that gets no answer in 30 s is cancelled, reported, and not started again by itself', async () => {
    let t = 1000;
    const { au, up } = make({ extra: { now: () => t } });
    await up.check();
    await tick();
    assert.strictEqual(up.status().phase, 'downloading');
    t += 31000; up.tick();
    await tick();
    const st = up.status();
    assert.strictEqual(st.phase, 'available');
    assert.strictEqual(st.failed, true);
    assert.match(st.error, /did not start/);
    assert.strictEqual(st.downloadUrl, 'https://github.com/aidankeighron/all-in-one-emulator/releases/download/v1.4.0/Emulator-Menu-Setup-1.4.0.exe');
    await up.check();                                   // the next check does not start the same download again
    await tick();
    assert.strictEqual(au.downloads.length, 1);
    up.download().catch(() => {});                      // pressing Download does
    await tick();
    assert.strictEqual(au.downloads.length, 2);
});

test('data that stops for 90 s gives the stalled message; data resets the 30 s wait', async () => {
    let t = 1000;
    const { au, up } = make({ extra: { now: () => t } });
    await up.check(); await tick();
    t += 20000; au.downloads[0].progress(5);
    t += 40000; up.tick(); await tick();                 // 40 s after the data: still waiting
    assert.strictEqual(up.status().phase, 'downloading');
    t += 51000; up.tick(); await tick();
    assert.match(up.status().error, /no data for 90 seconds/);
});

test('a cancel that does not end the hung request is forced after 5 s, so the screen is not stuck', async () => {
    let t = 1000;
    const au = fakeAutoUpdater();
    au.downloadUpdate = () => new Promise(() => {});    // never answers, ignores the cancel
    const { up } = make({ au, extra: { now: () => t } });
    await up.check(); await tick();
    const pending = up.download();
    pending.catch(() => {});
    t += 31000; up.tick();
    assert.strictEqual(up.status().phase, 'downloading');
    t += 6000; up.tick(); await tick();
    assert.strictEqual(up.status().phase, 'available');
    assert.match(up.status().error, /did not start/);
    await assert.rejects(pending, /did not start/);
});

test('the debug log has the versions, the state and the events, and the probe is written to it', async () => {
    const calls = [];
    const fetchImpl = async (url, opts) => {
        calls.push(`${opts.method || 'GET'} ${url}`);
        return opts.method === 'HEAD'
            ? { status: 302, headers: { get: h => (h === 'location' ? 'https://objects.example.com/file' : null) } }
            : { status: 206, headers: { get: () => '1' }, arrayBuffer: async () => new ArrayBuffer(1) };
    };
    const { up } = make({ extra: { fetchImpl } });
    await up.check(); await tick(); await tick();
    const text = up.debugLog();
    assert.match(text, /version 1\.3\.1 \(nsis\)/);
    assert.match(text, /latest 1\.4\.0/);
    assert.match(text, /update available: 1\.4\.0/);
    assert.match(text, /probe github\.com: HTTP 302/);
    assert.match(text, /probe objects\.example\.com: HTTP 206/);
    assert.strictEqual(calls.length, 2);
});
