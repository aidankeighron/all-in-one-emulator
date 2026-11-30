const { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, screen, shell } = require('electron');
const path = require('path');
const config = require('../ui/lib/config');
const server = require('../ui/server');
const daemonLifecycle = require('../ui/lib/daemon-lifecycle');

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

async function createWindow() {
    const daemonResult = await daemonLifecycle.start({
        wsPort: Number(process.env.VIRTUALPAD_PORT) || 26780,
        dsuPort: Number(process.env.VIRTUALPAD_DSU_PORT) || 26760
    });
    if (!daemonResult.started) {
        console.warn(`[MAIN] Virtualpad daemon not started (${daemonResult.reason || 'unavailable'}); using fallback controller mode`);
    }

    const { port } = await server.start({ port: 0, onGameState, onPause, onRestart: restartApp, onActivity });
    serverPort = port;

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
