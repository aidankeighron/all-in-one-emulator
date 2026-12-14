const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), `srv-${p}-`));
const home = tmp('home');
const cfgHome = tmp('cfg');
const roms = tmp('roms');
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = cfgHome;
process.env.APPDATA = cfgHome;
process.env.ROMS_DIR = roms;
process.env.MEDIA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'media-'));
process.env.EMU_NO_DAEMON = '1';
process.env.EMU_NO_HOTKEY = '1';

const server = require('../ui/server');
const { createPackagedUpdater } = require('../ui/lib/packagedupdater');

async function api(port, method, url, body) {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
        method,
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` },
        body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, body: await res.json() };
}

class Token { constructor() { this.cancelled = false; } cancel() { this.cancelled = true; if (this.onCancel) this.onCancel(); } }

function fakeAutoUpdater({ latest = '1.4.0' } = {}) {
    const au = new EventEmitter();
    au.downloads = [];
    au.checkForUpdates = async () => {
        const info = { version: latest, releaseNotes: 'Fixes' };
        const isUpdateAvailable = latest !== '1.3.1';
        au.emit(isUpdateAvailable ? 'update-available' : 'update-not-available', info);
        return { updateInfo: info, isUpdateAvailable };
    };
    au.downloadUpdate = token => new Promise((resolve, reject) => {
        token.onCancel = () => reject(new Error('cancelled'));
        au.downloads.push({ finish: () => { au.emit('update-downloaded', { version: latest }); resolve([]); } });
    });
    return au;
}

function packaged(kind = 'nsis', opts = {}) {
    const au = fakeAutoUpdater(opts);
    const ctl = { busy: false, installs: 0, hold: null, au };
    ctl.up = createPackagedUpdater({
        autoUpdater: au, kind, currentVersion: '1.3.1', CancellationToken: Token, autoDownload: false,
        isBusy: () => ctl.busy, env: {},
        quitAndInstall: () => { ctl.installs++; return ctl.hold || Promise.resolve(); }
    });
    return ctl;
}
const until = async (fn, ms = 2000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); } };

test('git checkout: the update routes keep the git updater, and download is refused', async () => {
    const { server: srv, port } = await server.start({ port: 0, packagedUpdater: null });
    try {
        const r = await api(port, 'GET', '/api/system/update');
        assert.strictEqual(r.status, 200);
        assert.ok(['git', 'dev', 'appimage', 'portable'].includes(r.body.kind));
        assert.ok('supported' in r.body && 'build' in r.body && 'canRestart' in r.body);
        assert.strictEqual(r.body.available, undefined, 'no packaged fields for a checkout');
        const d = await api(port, 'POST', '/api/system/update/download');
        assert.strictEqual(d.status, 409);
        assert.strictEqual(d.body.error, 'unsupported');
    } finally { srv.close(); }
});

test('portable: reports the Release page, download and Update are refused', async () => {
    const ctl = packaged('portable');
    const { server: srv, port } = await server.start({ port: 0, packagedUpdater: ctl.up });
    try {
        const r = await api(port, 'POST', '/api/system/update/check');
        assert.strictEqual(r.body.kind, 'portable');
        assert.strictEqual(r.body.available, true);
        assert.match(r.body.releaseUrl, /\/releases\/tag\/v1\.4\.0$/);
        for (const url of ['/api/system/update/download', '/api/system/update']) {
            const x = await api(port, 'POST', url);
            assert.strictEqual(x.status, 409);
            assert.strictEqual(x.body.error, 'unsupported');
            assert.match(x.body.releaseUrl, /releases/);
        }
        assert.strictEqual(ctl.installs, 0);
        assert.strictEqual(ctl.au.downloads.length, 0);
    } finally { srv.close(); }
});

test('installed copy: Update downloads first when the download is not done yet, then installs', async () => {
    const ctl = packaged('appimage');
    // the AppImage path is checked before install: give it a real file
    const file = path.join(home, 'Emulator-Menu.AppImage');
    fs.writeFileSync(file, 'old');
    ctl.up = createPackagedUpdater({
        autoUpdater: ctl.au, kind: 'appimage', currentVersion: '1.3.1', CancellationToken: Token, autoDownload: false,
        isBusy: () => false, env: { APPIMAGE: file }, quitAndInstall: async () => { ctl.installs++; }
    });
    const { server: srv, port } = await server.start({ port: 0, packagedUpdater: ctl.up });
    try {
        await api(port, 'POST', '/api/system/update/check');
        let r = await api(port, 'POST', '/api/system/update');
        assert.strictEqual(r.status, 200);
        await until(() => ctl.au.downloads.length === 1);
        ctl.au.downloads[0].finish();
        await until(() => ctl.installs === 1);
        assert.strictEqual(fs.readFileSync(`${file}.previous`, 'utf8'), 'old');
        r = await api(port, 'GET', '/api/system');
        assert.strictEqual(r.body.job.phase, 'done');
    } finally { srv.close(); }
});

// last: its install is held (the app would have quit), so its system job stays running
test('installed copy: GET, check, download and Update use the packaged updater', async () => {
    const ctl = packaged('nsis');
    const { server: srv, port } = await server.start({ port: 0, packagedUpdater: ctl.up });
    try {
        let r = await api(port, 'GET', '/api/system/update');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.kind, 'nsis');
        assert.strictEqual(r.body.supported, true);
        assert.strictEqual(r.body.available, false);
        assert.strictEqual(r.body.canRestart, true);
        assert.ok(r.body.build);

        // nothing known yet: Update and download are refused
        assert.strictEqual((await api(port, 'POST', '/api/system/update')).body.error, 'nothing');
        assert.strictEqual((await api(port, 'POST', '/api/system/update/download')).body.error, 'nothing');

        r = await api(port, 'POST', '/api/system/update/check');
        assert.strictEqual(r.body.available, true);
        assert.strictEqual(r.body.latest, '1.4.0');
        assert.strictEqual(r.body.notes, 'Fixes');
        assert.strictEqual(r.body.phase, 'available');
        assert.strictEqual(ctl.au.downloads.length, 0, 'autoDownload off in this test');

        // a game running: download and Update both refused
        ctl.busy = true;
        r = await api(port, 'POST', '/api/system/update/download');
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.body.error, 'busy');
        r = await api(port, 'POST', '/api/system/update');
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.body.error, 'busy');
        ctl.busy = false;

        r = await api(port, 'POST', '/api/system/update/download');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.phase, 'downloading');
        ctl.au.downloads[0].finish();
        await until(() => ctl.up.status().downloaded);
        r = await api(port, 'GET', '/api/system/update');
        assert.strictEqual(r.body.canInstall, true);

        // Update: a system job; a second press while it runs is refused, so is a download
        ctl.hold = new Promise(() => {});      // the app would quit here
        r = await api(port, 'POST', '/api/system/update');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.job.kind, 'update');
        await until(() => ctl.installs === 1);
        r = await api(port, 'POST', '/api/system/update');
        assert.strictEqual(r.status, 409);
        assert.match(r.body.message, /already in progress/);
        assert.strictEqual((await api(port, 'POST', '/api/system/update/download')).status, 409);
        assert.strictEqual(ctl.installs, 1);
        assert.strictEqual((await api(port, 'GET', '/api/system')).body.job.phase, 'running');
    } finally { srv.close(); }
});


test('installed copy: GET /api/system/update/log returns the updater debug log', async () => {
    const ctl = packaged('nsis');
    const { server: srv, port } = await server.start({ port: 0, packagedUpdater: ctl.up });
    try {
        const r = await api(port, 'GET', '/api/system/update/log');
        assert.strictEqual(r.status, 200);
        assert.match(r.body.text, /Emulator Menu update log/);
        assert.match(r.body.text, /\(nsis\)/);
    } finally { await new Promise(res => srv.close(res)); }
});
