// Updating an installed copy of the menu (the Windows installer, the Linux AppImage) from GitHub Releases, with
// electron-updater's autoUpdater (injected, so the tests use a fake). A git checkout keeps ui/lib/updater.js (git pull);
// the portable Windows program only says a newer version is out and links to its Release page.
//
// The rules (S13, owner decisions): check on every start and when Settings -> System opens; download in the background,
// but never while a game runs or launches (a download is stopped when a game starts and taken up again when it ends or at
// the next check); install only when the owner presses Update. The AppImage is copied to "<file>.previous" first, so the
// old version can be put back by hand (electron-updater deletes the old file before it moves the new one in).
const fs = require('fs');
const path = require('path');

const KINDS = ['nsis', 'appimage', 'portable', 'git', 'dev'];

// What kind of copy this is. nsis/appimage update themselves, portable only reports, git uses updater.js, dev cannot update.
function detectKind({ env = process.env, isPackaged = false, platform = process.platform, root = path.resolve(__dirname, '..', '..'), exists = fs.existsSync } = {}) {
    if (env.PORTABLE_EXECUTABLE_DIR) return 'portable';     // set by electron-builder's portable launcher
    if (env.APPIMAGE) return 'appimage';
    if (isPackaged) return platform === 'win32' ? 'nsis' : 'dev';    // an unpacked Linux build: nothing to update
    if (exists(path.join(root, '.git'))) return 'git';
    return 'dev';
}

const REASONS = {
    git: 'This copy is a git checkout: it updates with git pull.',
    dev: 'This copy of the menu cannot update itself.'
};

// Release notes come as HTML (from the GitHub feed), a list of {version, note}, or nothing: made plain text here
function plainNotes(notes) {
    if (!notes) return '';
    if (Array.isArray(notes)) return notes.map(n => `${n.version}\n${plainNotes(n.note)}`).join('\n\n').trim();
    return String(notes)
        .replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/(p|li|h\d|div)>/gi, '\n').replace(/<li[^>]*>/gi, '- ')
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
        .replace(/\n{3,}/g, '\n\n').trim();
}

class FallbackToken {
    constructor() { this.cancelled = false; }
    cancel() { this.cancelled = true; }
}
function defaultTokenClass() {
    try { return require('builder-util-runtime').CancellationToken; } catch { return FallbackToken; }
}

function createPackagedUpdater({
    autoUpdater, kind = 'dev', currentVersion = '0.0.0', owner = 'aidankeighron', repo = 'all-in-one-emulator',
    isBusy = () => false, quitAndInstall = null, autoDownload = true, env = process.env,
    copyFile = fs.copyFileSync, exists = fs.existsSync, onAppImageMoved = () => {}, now = () => Date.now(),
    log = () => {}, CancellationToken = defaultTokenClass()
} = {}) {
    if (!KINDS.includes(kind)) throw new Error(`Unknown install kind: ${kind}`);
    const selfUpdating = kind === 'nsis' || kind === 'appimage';
    const supported = selfUpdating || kind === 'portable';
    const state = {
        phase: 'idle',          // idle | checking | up-to-date | available | downloading | downloaded | installing | error
        latest: null, notes: '', releaseDate: null, progress: null, error: null, lastChecked: null, pausedForGame: false, downloadedVersion: null
    };
    let checking = null;
    let downloading = null;
    let token = null;
    let lastProgressAt = 0;
    let stalled = false;
    const STALL_MS = 90000;

    if (autoUpdater) {
        // electron-updater would start the download inside checkForUpdates, even during a game: this module decides instead
        autoUpdater.autoDownload = false;
        autoUpdater.autoInstallOnAppQuit = false;
        autoUpdater.allowPrerelease = false;
        autoUpdater.allowDowngrade = false;
        // Differential downloads use range requests that can hang behind GitHub's redirect (stuck at 0%): download the whole file
        autoUpdater.disableDifferentialDownload = true;
        autoUpdater.on('checking-for-update', () => { if (!downloading) state.phase = 'checking'; });
        autoUpdater.on('update-available', info => takeInfo(info, true));
        autoUpdater.on('update-not-available', info => takeInfo(info, false));
        autoUpdater.on('download-progress', p => {
            lastProgressAt = now();
            state.progress = { percent: Math.round((Number(p && p.percent) || 0) * 10) / 10, transferred: Number(p && p.transferred) || 0, total: Number(p && p.total) || 0, bytesPerSecond: Number(p && p.bytesPerSecond) || 0 };
        });
        autoUpdater.on('update-downloaded', info => {
            if (info && info.version) state.latest = info.version;
            state.downloadedVersion = state.latest;
            state.phase = 'downloaded';
            if (state.progress) state.progress.percent = 100;
            log(`Version ${state.latest} is downloaded`);
        });
        // nobody listening to 'error' would make it throw; the error is kept for the screen instead
        autoUpdater.on('error', err => { state.error = (err && err.message) || String(err); log(`error: ${state.error}`); });
        autoUpdater.on('appimage-filename-updated', file => { log(`AppImage is now ${file}`); try { onAppImageMoved(file); } catch (e) { log(`could not follow the new AppImage name: ${e.message}`); } });
    }

    function takeInfo(info, available) {
        state.lastChecked = now();
        state.error = null;
        if (info && info.version) state.latest = info.version;
        if (info) { state.notes = plainNotes(info.releaseNotes); state.releaseDate = info.releaseDate || null; }
        if (!available) { state.phase = 'up-to-date'; return; }
        if (downloading) return;
        // a newer Release than the one already downloaded: that one is downloaded instead
        if (state.phase !== 'downloaded' || (state.downloadedVersion && state.latest !== state.downloadedVersion)) state.phase = 'available';
    }

    const available = () => ['available', 'downloading', 'downloaded', 'installing'].includes(state.phase);
    const releaseUrl = () => `https://github.com/${owner}/${repo}/releases/${state.latest ? `tag/v${state.latest}` : 'latest'}`;

    // The answer for GET /api/system/update: updater.js's fields (so the git and packaged screens share them) plus the release's
    function status() {
        if (!supported) return { supported: false, kind, reason: REASONS[kind] || REASONS.dev, current: currentVersion };
        const isAvailable = available();
        return {
            supported: true,
            kind,
            current: currentVersion,
            version: { sha: null, date: null, subject: `Version ${currentVersion}` },
            branch: null,
            upstream: 'GitHub Releases',
            dirty: [],
            checked: state.lastChecked != null,
            behind: isAvailable ? 1 : 0,
            ahead: 0,
            changes: isAvailable && state.notes ? state.notes.split('\n').filter(Boolean).slice(0, 8) : [],
            phase: state.phase,
            available: isAvailable,
            latest: state.latest,
            notes: state.notes,
            releaseDate: state.releaseDate,
            progress: state.progress,
            downloaded: state.phase === 'downloaded',
            pausedForGame: state.pausedForGame,
            canDownload: selfUpdating && isAvailable && state.phase !== 'downloaded',
            canInstall: selfUpdating && state.phase === 'downloaded',
            releaseUrl: releaseUrl(),
            lastChecked: state.lastChecked ? new Date(state.lastChecked).toISOString() : null,
            ...(state.error ? { error: state.error } : {})
        };
    }

    // Asks GitHub for the newest Release. One check at a time (a second caller gets the same answer). Starts the background
    // download when there is something new and no game runs.
    function check() {
        if (!supported || !autoUpdater) return Promise.resolve(status());
        if (checking) return checking;
        if (!downloading && state.phase !== 'downloaded') state.phase = 'checking';
        checking = Promise.resolve()
            .then(() => autoUpdater.checkForUpdates())
            .then(result => {
                if (!result) { state.error = state.error || 'The updater is not active in this copy.'; if (state.phase === 'checking') state.phase = 'error'; }
                else if (result.updateInfo) takeInfo(result.updateInfo, !!result.isUpdateAvailable);
            })
            .catch(err => { state.error = (err && err.message) || String(err); if (state.phase === 'checking') state.phase = 'error'; })
            .then(() => {
                checking = null;
                if (autoDownload) maybeDownload();
                return status();
            });
        return checking;
    }

    function maybeDownload() {
        if (!selfUpdating || state.phase !== 'available' || downloading) return false;
        if (isBusy()) { state.pausedForGame = true; return false; }
        download().catch(() => {});
        return true;
    }

    // Downloads the new version (the sha512 from latest.yml is checked by electron-updater). Resolves when it is on disk.
    function download() {
        if (kind === 'portable') return Promise.reject(Object.assign(new Error('The portable program does not update itself: download the new version from the Release page.'), { code: 'UNSUPPORTED' }));
        if (!selfUpdating) return Promise.reject(Object.assign(new Error(REASONS[kind] || REASONS.dev), { code: 'UNSUPPORTED' }));
        if (state.phase === 'downloaded') return Promise.resolve(status());
        if (downloading) return downloading;
        if (state.phase !== 'available') return Promise.reject(Object.assign(new Error('There is no new version to download (check first).'), { code: 'NOTHING' }));
        if (isBusy()) { state.pausedForGame = true; return Promise.reject(Object.assign(new Error('Quit the game first'), { code: 'BUSY' })); }
        state.phase = 'downloading';
        state.pausedForGame = false;
        state.error = null;
        state.progress = state.progress && state.progress.percent < 100 ? state.progress : { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 };
        token = new CancellationToken();
        lastProgressAt = now();
        stalled = false;
        const mine = token;
        log(`Downloading version ${state.latest}`);
        let started;
        try { started = Promise.resolve(autoUpdater.downloadUpdate(mine)); } catch (err) { started = Promise.reject(err); }
        downloading = started
            .then(() => { state.phase = 'downloaded'; state.downloadedVersion = state.latest; state.progress = { ...(state.progress || {}), percent: 100 }; return status(); })
            .catch(err => {
                if (mine.cancelled && stalled) { state.phase = 'available'; state.error = 'The download stalled (no data for 90 seconds). Press Download to try again.'; throw new Error(state.error); }
                if (mine.cancelled) { state.phase = 'available'; throw Object.assign(new Error('The download was stopped for a game; it goes on later'), { code: 'PAUSED' }); }
                state.phase = 'available';
                state.error = (err && err.message) || String(err);
                throw err;
            })
            .finally(() => { downloading = null; if (token === mine) token = null; });
        return downloading;
    }

    // A game is starting: stop a download (taken up again when the game ends, see watch(), or at the next check)
    function pause() {
        if (!downloading || !token) return false;
        state.pausedForGame = true;
        log('Download stopped while a game runs');
        token.cancel();
        return true;
    }

    // Every few seconds: stop the download while a game runs, take it up again once it ends
    function tick() {
        if (downloading && token && !isBusy() && now() - lastProgressAt > STALL_MS) { stalled = true; log('Download stalled: no data for 90 seconds'); token.cancel(); return; }
        if (isBusy()) { if (downloading) pause(); return; }
        if (state.pausedForGame && autoDownload && state.phase === 'available') maybeDownload();
        else if (state.phase !== 'available') state.pausedForGame = false;
    }
    let timer = null;
    function watch(ms = 5000) {
        if (timer) return;
        timer = setInterval(tick, ms);
        if (timer.unref) timer.unref();
    }
    function stop() { if (timer) clearInterval(timer); timer = null; }

    // Installs the downloaded version and starts the app again on it. The caller (the server) has already refused this while a
    // game runs or another system job runs; checked again here. quitAndInstall (electron/main.js) stops the daemon first.
    async function install() {
        if (!selfUpdating) throw Object.assign(new Error(kind === 'portable' ? 'The portable program does not update itself: download the new version from the Release page.' : (REASONS[kind] || REASONS.dev)), { code: 'UNSUPPORTED' });
        if (isBusy()) throw Object.assign(new Error('Quit the game first'), { code: 'BUSY' });
        if (state.phase !== 'downloaded') throw Object.assign(new Error(state.phase === 'downloading' ? 'The update is still downloading' : 'There is no downloaded update to install'), { code: 'NOT_READY' });
        if (typeof quitAndInstall !== 'function') throw Object.assign(new Error('This copy cannot install updates'), { code: 'UNSUPPORTED' });
        let previous = null;
        if (kind === 'appimage') {
            const file = env.APPIMAGE;
            if (!file || !path.isAbsolute(file) || !exists(file)) throw Object.assign(new Error('Could not find this AppImage to replace'), { code: 'NO_APPIMAGE' });
            previous = `${file}.previous`;
            copyFile(file, previous);        // a copy: electron-updater deletes the original before it moves the new file in
            log(`Kept the current version as ${previous}`);
        }
        state.phase = 'installing';
        log(`Installing version ${state.latest}`);
        try {
            await quitAndInstall();
        } catch (err) {
            state.phase = 'downloaded';
            throw err;
        }
        return { installing: true, version: state.latest, previous };
    }

    return { kind: () => kind, busy: () => !!isBusy(), status, check, download, install, pause, tick, watch, stop, releaseUrl, supported };
}

module.exports = { createPackagedUpdater, detectKind, plainNotes, KINDS };
