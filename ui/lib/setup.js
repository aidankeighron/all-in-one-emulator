// First-run setup: a short checklist that gets a fresh install working. Pure logic with injected probes so it is testable;
// the server turns the items into a screen and runs the actions.
const fs = require('fs');
const os = require('os');
const path = require('path');

const VIGEM_URL = 'https://github.com/nefarius/ViGEmBus/releases/latest';   // never bundled: the official page only
const APPIMAGE_NAME = 'Emulator-Menu.AppImage';

function stableAppImagePath(home = os.homedir()) { return path.join(home, 'Applications', APPIMAGE_NAME); }

// Copy the running AppImage to the stable path (no version in the name, so updates replace it in place and the kiosk
// launcher keeps working) and add a menu entry. Returns { to, desktop }.
function installAppImage({ from, home = os.homedir(), fsImpl = fs, iconFrom } = {}) {
    if (!from || !path.isAbsolute(from) || !fsImpl.existsSync(from)) throw Object.assign(new Error('The AppImage file was not found'), { code: 'missing' });
    const to = stableAppImagePath(home);
    if (path.resolve(from) !== path.resolve(to)) {
        fsImpl.mkdirSync(path.dirname(to), { recursive: true });
        const tmp = `${to}.tmp-${process.pid}`;
        fsImpl.copyFileSync(from, tmp);
        fsImpl.chmodSync(tmp, 0o755);
        fsImpl.renameSync(tmp, to);
    }
    const appsDir = path.join(home, '.local', 'share', 'applications');
    fsImpl.mkdirSync(appsDir, { recursive: true });
    const desktop = path.join(appsDir, 'emulator-menu.desktop');
    const q = s => `"${s.replace(/(["\\`$])/g, '\\$1')}"`;
    fsImpl.writeFileSync(desktop, ['[Desktop Entry]', 'Type=Application', 'Name=Emulator Menu', 'Comment=Wii-style menu for Dolphin and Ryujinx',
        `Exec=${q(to)} %U`, ...(iconFrom ? [`Icon=${iconFrom}`] : []), 'Categories=Game;', 'Terminal=false', ''].join('\n'));
    return { to, desktop };
}

function createSetup({
    platform = process.platform, env = process.env, home = os.homedir(), fsImpl = fs,
    getRomsDir, isDone = () => false, setDone = () => {},
    daemonRunning = () => false, emulators = async () => ({ flatpak: true, emulators: [] }),
    probeVigem = async () => false, probeNetd = null, probeFfmpeg = async () => ({ found: true }), ffmpegHint = 'Install ffmpeg with your package manager.', iconPath
} = {}) {
    async function items() {
        const out = [];
        const romsDir = getRomsDir();
        const romsOk = fsImpl.existsSync(romsDir);
        out.push({ id: 'roms', title: 'Games folder', state: romsOk ? 'ok' : 'todo', detail: romsOk ? romsDir : `${romsDir} does not exist yet`, action: romsOk ? null : { id: 'roms', label: 'Create it' } });
        const dr = !!daemonRunning();
        out.push({ id: 'daemon', title: 'Controllers', state: dr ? 'ok' : 'info', detail: dr ? 'The controller helper is running.' : 'The controller helper is not running yet. Plug in a controller; the menu starts it by itself.', action: null });
        if (probeNetd) {   // My devices: info only, the app works without it
            const n = await probeNetd();
            out.push({ id: 'netd', title: 'Device network helper', state: n.found ? 'ok' : 'info', detail: n.found ? 'Found. My devices can link your own computers.' : 'Not found in this copy, so My devices is off. Reinstall the app to get it.', action: null });
        }
        if (platform === 'win32') {
            const v = await probeVigem();
            out.push({ id: 'vigem', title: 'ViGEmBus (virtual controllers)', state: v ? 'ok' : 'todo', detail: v ? 'Installed.' : 'Needed for the controller helper. It is a separate download from its own page; it is not bundled.', action: v ? null : { id: 'vigem', label: 'Open the download page', url: VIGEM_URL } });
        }
        let emu = { flatpak: true, emulators: [] };
        try { emu = await emulators(); } catch { /* shown as not installed */ }
        if (platform !== 'win32') out.push({ id: 'flatpak', title: 'Flatpak', state: emu.flatpak ? 'ok' : 'todo', detail: emu.flatpak ? 'Found.' : 'Emulators install through Flatpak. Install flatpak with your system package manager, then reopen setup.', action: null });
        for (const e of emu.emulators || []) {
            const can = e.installable !== false;
            out.push({ id: `emulator:${e.id}`, title: e.name, state: e.installed ? 'ok' : 'todo', detail: e.installed ? 'Installed.' : (e.description || ''), action: e.installed ? null : { id: 'emulator', emulator: e.id, label: can ? 'Install' : 'Open the download page', url: can ? undefined : e.download } });
        }
        let ff = { found: true };
        try { ff = await probeFfmpeg(); } catch { ff = { found: false }; }
        const win = platform === 'win32';
        out.push({ id: 'ffmpeg', title: 'ffmpeg (movies)', optional: true, state: ff.found ? 'ok' : (win ? 'todo' : 'info'),
            detail: ff.found ? `Found${ff.version ? ` (version ${ff.version})` : ''}.` : win ? 'Needed for MKV files and AC-3/DTS sound. Downloaded from its own site when you press the button; never bundled.' : ffmpegHint,
            action: ff.found || !win ? null : { id: 'ffmpeg', label: 'Download' } });
        const appImage = platform === 'linux' && env.APPIMAGE;
        if (appImage) {
            const target = stableAppImagePath(home);
            const there = path.resolve(env.APPIMAGE) === path.resolve(target);
            out.push({ id: 'appimage', title: 'Install the menu', state: there ? 'ok' : 'todo', detail: there ? target : `Copy it to ${target} and add a menu entry, so updates and kiosk mode keep working.`, action: there ? null : { id: 'appimage', label: 'Install' } });
        }
        return out;
    }
    async function status() { return { done: !!isDone(), items: await items() }; }
    function run(actionId) {
        if (actionId === 'roms') { fsImpl.mkdirSync(getRomsDir(), { recursive: true }); return { ok: true }; }
        if (actionId === 'appimage') {
            if (!env.APPIMAGE) throw Object.assign(new Error('This is not an AppImage'), { code: 'invalid' });
            return { ok: true, ...installAppImage({ from: env.APPIMAGE, home, fsImpl, iconFrom: iconPath }) };
        }
        if (actionId === 'done') { setDone(true); return { ok: true }; }
        throw Object.assign(new Error('Unknown setup step'), { code: 'invalid' });
    }
    return { items, status, run };
}

module.exports = { createSetup, installAppImage, stableAppImagePath, VIGEM_URL, APPIMAGE_NAME };
