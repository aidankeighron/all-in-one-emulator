const { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, powerSaveBlocker, screen, shell } = require('electron');
const path = require('path');
const config = require('../ui/lib/config');
const server = require('../ui/server');
const daemonLifecycle = require('../ui/lib/daemon-lifecycle');
const packagedUpdaterLib = require('../ui/lib/packagedupdater');

// Note: Ubuntu 24.04 blocks Chromium's sandbox for apps like this. That is checked before any JS
// runs, so --no-sandbox is passed by `npm start` and by the AppImage launcher (scripts/after-pack.js).

const cliFullscreen = process.argv.includes('--fullscreen') || process.env.FULLSCREEN === '1';
const cliWindowed = process.argv.includes('--windowed') || process.env.FULLSCREEN === '0';
const launchFullscreen = cliWindowed ? false : (cliFullscreen || process.env.EMULATOR_MENU_KIOSK === '1' || config.getLaunchFullscreen());

// Never touch the desktop's keyring. Chromium (inside Electron) opens it as it starts, and after an automatic sign-in
// (kiosk mode) the keyring is still locked, so Ubuntu put an "unlock your login keyring" password box over the menu at
// every start. The menu keeps no secrets there; this stores Chromium's own little data in its folder instead.
app.commandLine.appendSwitch('password-store', 'basic');
let win = null;
let pauseWin = null;       // the pause menu: a transparent window over everything, so it shows on top of the game
let padWatchWin = null;    // Windows: a hidden window that keeps reading the controllers while a game runs (ui/padwatch.html)
let serverPort = 0;
let hiddenForGame = false;

// Kiosk mode (started by its launcher, or --fullscreen): the menu is what the controllers see. The desktop is still there for
// a keyboard and mouse (Alt+Tab away to it), and a controller brings the menu back.
const kiosk = process.env.EMULATOR_MENU_KIOSK === '1' || cliFullscreen;

// Puts the menu back on screen, full screen in kiosk mode, in front. The desktop does not let a window in the background
// take the focus by itself, so it is put on top for a moment.
function bringBack() {
    if (!win) return;
    if (!win.isVisible()) win.show();
    if (win.isMinimized()) win.restore();
    if (kiosk && !win.isFullScreen()) win.setFullScreen(true);
    win.setAlwaysOnTop(true);
    win.moveTop();
    win.focus();
    setTimeout(() => { if (win) win.setAlwaysOnTop(false); }, 400);
}

// A controller was used (any button or stick, whatever window has the focus): in kiosk mode the menu comes to the front,
// unless a game is playing or the menu already is in front
function onActivity() {
    if (!kiosk || !win || server.isGameRunning()) return;
    if (win.isFocused() && win.isVisible() && !win.isMinimized()) return;
    bringBack();
}

// A movie is playing: keep the display awake (one blocker at most), let it sleep again when it stops or the app quits
let displayBlocker = null;
function onMediaPlaying(on) {
    if (on && displayBlocker === null) displayBlocker = powerSaveBlocker.start('prevent-display-sleep');
    else if (!on && displayBlocker !== null) {
        if (powerSaveBlocker.isStarted(displayBlocker)) powerSaveBlocker.stop(displayBlocker);
        displayBlocker = null;
    }
}

// A fullscreen menu would cover the emulator window, so get out of the way while a game runs. When the game ends, in any
// way (a crash included), the menu comes back; once more a moment later, after the emulator's last windows are gone.
function onGameState(running) {
    if (!win) return;
    if (running && win.isFullScreen()) {
        hiddenForGame = true;
        win.minimize();
    } else if (!running && (hiddenForGame || kiosk)) {
        hiddenForGame = false;
        bringBack();
        setTimeout(() => { if (!server.isGameRunning()) bringBack(); }, 1200);
    }
}



// The pause menu (Back + Start held in a game) is its own frameless, transparent window that covers the screen and sits above
// everything, so the frozen game stays visible behind it. The menu window is left alone.
function createPauseWindow() {
    if (pauseWin) return pauseWin;
    pauseWin = new BrowserWindow({
        show: false,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        skipTaskbar: true,
        resizable: false,
        alwaysOnTop: true,
        title: 'Emulator Menu: paused',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            autoplayPolicy: 'no-user-gesture-required',
            // The window waits hidden for a long time. Throttled, its status check slowed to once a second or (after
            // five minutes hidden) once a minute, so when it was shown the menu could take that long to appear and
            // react. Unthrottled it is ready the moment it is shown, like the controller watch window below.
            backgroundThrottling: false
        }
    });
    pauseWin.on('closed', () => { pauseWin = null; });
    pauseWin.loadURL(`http://127.0.0.1:${serverPort}/?pause=1`);
    return pauseWin;
}

function onPause(paused) {
    if (paused) {
        const w = createPauseWindow();
        const { bounds } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
        w.setBounds(bounds);
        w.setAlwaysOnTop(true, 'screen-saver');
        w.show();
        w.setFullScreen(true);       // exactly the whole screen: the desktop may otherwise leave a gap (a top bar) in a corner
        w.moveTop();
        // On Windows this often does not get the focus (a background app may not take it from the fullscreen game), so
        // the page does not rely on it: it reads the controllers through virtualpad-daemon (ui/index.html, daemonMenu).
        w.focus();
        w.webContents.focus();
        // Open the menu now rather than at the page's next status check
        w.webContents.executeJavaScript('window.pauseWindowShown && window.pauseWindowShown()', true).catch(() => {});
    } else if (pauseWin) {
        pauseWin.setFullScreen(false);
        pauseWin.hide();
    }
}

// Windows: the menu cannot read the controllers by itself while a game has the screen (on Linux it reads the joystick devices,
// see ui/lib/hotkey.js), so Back + Start would never open the pause menu. The app's own window can, through its gamepad list,
// but only while the page counts as visible: a hidden window whose page is kept "visible" (no background throttling) does
// that, and never takes the focus from the game.
function createPadWatchWindow() {
    if (process.platform !== 'win32' || padWatchWin) return;
    padWatchWin = new BrowserWindow({
        show: false,
        width: 200,
        height: 100,
        skipTaskbar: true,
        focusable: false,
        title: 'Emulator Menu: controller watch',
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false
        }
    });
    padWatchWin.on('closed', () => { padWatchWin = null; });
    padWatchWin.loadURL(`http://127.0.0.1:${serverPort}/padwatch.html`);
}

// After an update: start again on the new code, with the same arguments (kiosk mode starts full screen). A "." for the
// project folder (npm start) is made absolute, since the new process may not start in the same folder.
function restartApp() {
    const finishRestart = () => {
        // kiosk mode's launcher starts it again by itself (a relaunch as well would make two)
        if (process.env.EMULATOR_MENU_KIOSK === '1') {
            return app.exit(0);
        }
        const root = path.resolve(__dirname, '..');
        app.relaunch({ args: process.argv.slice(1).map(a => (a === '.' ? root : a)) });
        return app.exit(0);
    };
    void daemonLifecycle.stop().finally(finishRestart);
}

// An installed copy (the Windows installer, the AppImage, the portable program) updates from GitHub Releases; a git checkout
// keeps the git-pull updater (ui/lib/updater.js), so nothing is made here for it. See S13 step 5.
const UPDATE_REPO = { owner: 'aidankeighron', repo: 'all-in-one-emulator' };
function createPackagedUpdater() {
    if (!app.isPackaged) return null;
    const kind = packagedUpdaterLib.detectKind({ isPackaged: true });
    if (!['nsis', 'appimage', 'portable'].includes(kind)) return null;
    let autoUpdater;
    let CancellationToken;
    try {
        ({ autoUpdater, CancellationToken } = require('electron-updater'));
    } catch (err) {
        console.warn(`[UPDATE] electron-updater is missing (${err.message}); this copy cannot update itself`);
        return null;
    }
    const tag = msg => `[UPDATE] ${msg}`;
    // electron-updater's own messages go to the console and into the updater's debug log (Settings -> System -> Copy debug log)
    let updater = null;
    const keep = m => { try { if (updater) updater.note(`updater: ${String(m).slice(0, 400)}`); } catch { /* the log is only a help */ } };
    autoUpdater.logger = { info: m => { console.log(tag(m)); keep(m); }, warn: m => { console.warn(tag(m)); keep(`warn: ${m}`); }, error: m => { console.error(tag(m)); keep(`error: ${m}`); }, debug: m => keep(`debug: ${m}`) };
    // The portable program has no app-update.yml of its own: the feed is given here (it is only read, never installed from)
    if (kind === 'portable') autoUpdater.setFeedURL({ provider: 'github', ...UPDATE_REPO });
    updater = packagedUpdaterLib.createPackagedUpdater({
        autoUpdater, CancellationToken, kind, fetchImpl: typeof fetch === 'function' ? fetch : null, currentVersion: app.getVersion(), ...UPDATE_REPO,
        isBusy: () => server.isGameRunning(),
        log: msg => console.log(tag(msg)),
        // electron-updater moved the AppImage to a new (versioned) name: kiosk mode's launcher starts that one from now on
        onAppImageMoved: file => {
            if (server.followAppImage(file)) console.log(tag(`kiosk mode now starts ${file}`));
            if (!kioskLauncher) app.relaunch({ execPath: file, args: process.argv.slice(1) });
        },
        quitAndInstall: () => installUpdate(autoUpdater, kind)
    });
    return updater;
}

const kioskLauncher = process.env.EMULATOR_MENU_KIOSK === '1';

// Installs the downloaded update and starts the new version. The daemon is stopped first (a running virtualpad-daemon.exe
// would stop the Windows installer replacing it). Windows: the installer runs silently ("--updated /S --force-run") and
// starts the app when done. AppImage: electron-updater replaces the file, then the app starts again here through
// app.relaunch (which runs once this copy has quit, so the single-instance lock is free); under kiosk mode's launcher
// nothing is started here, the launcher starts the (replaced) file itself.
async function installUpdate(autoUpdater, kind) {
    await daemonLifecycle.stop().catch(() => {});
    if (kind === 'appimage') {
        if (!kioskLauncher) app.relaunch({ execPath: process.env.APPIMAGE, args: process.argv.slice(1) });
        autoUpdater.quitAndInstall(true, false);
    } else {
        autoUpdater.quitAndInstall(true, !kioskLauncher);
    }
}

// The wrap key for emu-netd's secrets file (S5, plans/round3/P1-s5-identity-pairing.md "Electron wrap key"): 32 random
// bytes kept in <configDir>/identity/wrap.bin, encrypted by the desktop keyring through the async safeStorage API (the
// sync one is deprecated). No real keyring (basic_text / unknown) -> no key, netd keeps a plain 0600 file. A wrap.bin
// that cannot be decrypted -> no key and error 'unreadable', so netd reports locked (never a new identity). The key goes
// to netd on stdin only; nothing here is logged, and errors carry no detail.
function createSecretWrap() {
    const fs = require('fs');
    const crypto = require('crypto');
    const dir = path.join(path.dirname(config.configFile), 'identity');
    const file = path.join(dir, 'wrap.bin');
    const writeWrap = blob => {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const tmp = `${file}.tmp-${process.pid}`;
        try {
            const fd = fs.openSync(tmp, 'w', 0o600);
            try { fs.writeSync(fd, blob); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
            if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600);
            fs.renameSync(tmp, file);
        } catch (err) {
            try { fs.unlinkSync(tmp); } catch { /* not there */ }
            throw err;
        }
    };
    const load = async () => {
        const { safeStorage } = require('electron');
        const backend = process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : 'os';
        let available = false;
        try { available = await safeStorage.isAsyncEncryptionAvailable(); } catch { available = false; }
        if (!available || backend === 'basic_text' || backend === 'unknown') return { key: null, backend };
        let blob = null;
        try { blob = fs.readFileSync(file); } catch (err) { if (err.code !== 'ENOENT') return { key: null, backend, error: 'unreadable' }; }
        if (blob) {
            let res;
            try { res = await safeStorage.decryptStringAsync(blob); } catch { return { key: null, backend, error: 'unreadable' }; }
            const hex = res && typeof res.result === 'string' ? res.result : '';
            if (!/^[0-9a-f]{64}$/.test(hex)) return { key: null, backend, error: 'unreadable' };
            if (res.shouldReEncrypt) {
                try { writeWrap(await safeStorage.encryptStringAsync(hex)); } catch { /* the old blob still decrypts */ }
            }
            return { key: hex, backend };
        }
        const hex = crypto.randomBytes(32).toString('hex');
        try { writeWrap(await safeStorage.encryptStringAsync(hex)); } catch { return { key: null, backend, error: 'unwritable' }; }
        return { key: hex, backend };
    };
    let pending = null;
    // One load per run (no race between two callers making two keys); a failed load is tried again next time
    return {
        get() {
            if (!pending) pending = load().then(r => { if (!r.key) pending = null; return r; }, () => { pending = null; return { key: null, backend: 'unknown', error: 'unavailable' }; });
            return pending;
        }
    };
}

async function createWindow() {
    const daemonResult = await daemonLifecycle.start({
        wsPort: Number(process.env.VIRTUALPAD_PORT) || 26780,
        dsuPort: Number(process.env.VIRTUALPAD_DSU_PORT) || 26760
    });
    if (!daemonResult.started) {
        console.warn(`[MAIN] Virtualpad daemon not started (${daemonResult.reason || 'unavailable'}); using fallback controller mode`);
    }

    const packagedUpdater = createPackagedUpdater();
    const { port } = await server.start({ port: 0, onGameState, onPause, onRestart: restartApp, onActivity, onMediaPlaying, packagedUpdater, secretWrap: createSecretWrap() });
    serverPort = port;
    if (packagedUpdater) {
        // Checked a few seconds after every start (and when Settings -> System opens, by the page), then every hour for a
        // menu left running; the download starts by itself when no game runs, the install waits for the Update button
        const check = () => packagedUpdater.check().then(st => {
            if (st.error) console.warn(`[UPDATE] check: ${st.error}`);
            else console.log(`[UPDATE] ${st.available ? `version ${st.latest} is out` : 'up to date'} (this is ${st.current}, ${packagedUpdater.kind()})`);
        });
        setTimeout(check, 5000).unref();
        setInterval(check, 60 * 60 * 1000).unref();
        packagedUpdater.watch();
    }

    win = new BrowserWindow({
        width: 1280,
        height: 720,
        fullscreen: launchFullscreen,
        autoHideMenuBar: true,
        backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0f16' : '#e3eaf0',   // matches the page's first paint (the saved Light/Dark choice then applies)
        title: 'Emulator Menu',
        icon: path.join(__dirname, '..', 'ui', 'assets', 'icon.png'),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            autoplayPolicy: 'no-user-gesture-required'
        }
    });
    win.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && input.key === 'F11') {
            win.setFullScreen(!win.isFullScreen());
            event.preventDefault();
        }
    });
    // the hidden windows must not keep the app open
    win.on('closed', () => { win = null; if (pauseWin) pauseWin.destroy(); if (padWatchWin) padWatchWin.destroy(); });
    win.loadURL(`http://127.0.0.1:${port}`);
    win.webContents.once('did-finish-load', () => { createPauseWindow(); createPadWatchWindow(); });   // ready (hidden) before they are needed
}

// Windows: choose an emulator's program
ipcMain.handle('pick-file', async (event, filterName) => {
    const result = await dialog.showOpenDialog(win, {
        properties: ['openFile'],
        filters: [{ name: String(filterName || 'Program'), extensions: ['exe'] }, { name: 'All files', extensions: ['*'] }]
    });
    return result.canceled ? null : result.filePaths[0];
});

// Links in Settings (an emulator's download page) open in the normal browser, https only
ipcMain.handle('open-external', async (event, url) => {
    if (typeof url === 'string' && /^https:\/\//i.test(url)) await shell.openExternal(url);
});

// Opens a folder in the file manager (the emulators folder)
ipcMain.handle('open-path', async (event, dir) => {
    if (typeof dir === 'string' && path.isAbsolute(dir)) {
        require('fs').mkdirSync(dir, { recursive: true });
        await shell.openPath(dir);
    }
});

ipcMain.handle('pick-folder', async () => {
    const result = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    return result.canceled ? null : result.filePaths[0];
});

if (!app.requestSingleInstanceLock()) {
    app.exit(3);        // another copy runs (kiosk mode's launcher stops on this code)
} else {
    app.on('second-instance', () => {
        if (win) {
            if (win.isMinimized()) win.restore();
            win.focus();
        }
    });
    Menu.setApplicationMenu(null);
    // Windows groups the taskbar icon (and keeps a pinned one working) by this id: it matches the installer's appId
    if (process.platform === 'win32') app.setAppUserModelId('com.aidankeighron.emulatormenu');
    app.whenReady().then(createWindow);
    let daemonStoppedForQuit = false;
    app.on('before-quit', (event) => {
        onMediaPlaying(false);
        if (daemonStoppedForQuit || !daemonLifecycle.isRunning()) {
            return;
        }
        event.preventDefault();
        void daemonLifecycle.stop().finally(() => {
            daemonStoppedForQuit = true;
            app.quit();
        });
    });
    app.on('window-all-closed', () => {
        void daemonLifecycle.stop().finally(() => {
            daemonStoppedForQuit = true;
            app.quit();
        });
    });
}
