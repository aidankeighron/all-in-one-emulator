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
    log = () => {}, CancellationToken = defaultTokenClass(), fetchImpl = null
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
    let gotData = false;          // a progress event came in during this download
    let stallMessage = '';
    let cancelledAt = 0;
    let abortDownload = null;     // rejects the pending download() promise when the cancel did not end it
    let failedVersion = null;     // the version whose download failed: not started again by itself (a manual press still works)
    let loggedBucket = -1;
    const STALL_MS = 90000;       // no data for this long once data had started
    const FIRST_BYTE_MS = 30000;  // no data at all this long after the start (GitHub never answered)
    const FORCE_MS = 5000;        // the cancel should end the download within this; else it is dropped here
    const events = [];            // the debug log (Settings -> System -> Copy debug log)
    const note = msg => { events.push(`${new Date(now()).toISOString()} ${msg}`); if (events.length > 300) events.shift(); };
    const say = msg => { note(msg); try { log(msg); } catch { /* logging never breaks updating */ } };

    if (autoUpdater) {
        // electron-updater would start the download inside checkForUpdates, even during a game: this module decides instead
        autoUpdater.autoDownload = false;
        autoUpdater.autoInstallOnAppQuit = false;
        autoUpdater.allowPrerelease = false;
        autoUpdater.allowDowngrade = false;
        // Differential downloads use range requests that can hang behind GitHub's redirect (stuck at 0%): download the whole file
        autoUpdater.disableDifferentialDownload = true;
        autoUpdater.on('checking-for-update', () => { note('checking for an update'); if (!downloading) state.phase = 'checking'; });
        autoUpdater.on('update-available', info => { note(`update available: ${info && info.version}`); takeInfo(info, true); });
        autoUpdater.on('update-not-available', info => { note(`up to date (latest ${info && info.version})`); takeInfo(info, false); });
        autoUpdater.on('download-progress', p => {
            lastProgressAt = now();
            if (!gotData) { gotData = true; note('first data arrived'); }
            const bucket = Math.floor((Number(p && p.percent) || 0) / 10);
            if (bucket !== loggedBucket) { loggedBucket = bucket; note(`progress ${Math.round(Number(p && p.percent) || 0)}% (${Number(p && p.transferred) || 0} of ${Number(p && p.total) || 0} bytes)`); }
            state.progress = { percent: Math.round((Number(p && p.percent) || 0) * 10) / 10, transferred: Number(p && p.transferred) || 0, total: Number(p && p.total) || 0, bytesPerSecond: Number(p && p.bytesPerSecond) || 0 };
        });
        autoUpdater.on('update-downloaded', info => {
            if (info && info.version) state.latest = info.version;
            state.downloadedVersion = state.latest;
            state.phase = 'downloaded';
            failedVersion = null;
            if (state.progress) state.progress.percent = 100;
            say(`Version ${state.latest} is downloaded`);
        });
        // nobody listening to 'error' would make it throw; the error is kept for the screen instead
        autoUpdater.on('error', err => { state.error = (err && err.message) || String(err); say(`error: ${state.error}`); });
        autoUpdater.on('appimage-filename-updated', file => { say(`AppImage is now ${file}`); try { onAppImageMoved(file); } catch (e) { say(`could not follow the new AppImage name: ${e.message}`); } });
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

    // The installer's own address on the Release (for downloading it by hand when the in-app download does not work)
    function downloadUrl() {
        if (!state.latest) return null;
        const file = kind === 'nsis' ? `Emulator-Menu-Setup-${state.latest}.exe` : kind === 'appimage' ? `Emulator-Menu-${state.latest}.AppImage` : kind === 'portable' ? `Emulator-Menu-Portable-${state.latest}.exe` : null;
        return file ? `https://github.com/${owner}/${repo}/releases/download/v${state.latest}/${file}` : null;
    }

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
            downloadUrl: downloadUrl(),
            failed: !!(state.error && isAvailable && state.phase === 'available'),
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
        if (failedVersion && failedVersion === state.latest) return false;   // it failed once: the owner presses Download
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
        stalled = false; gotData = false; stallMessage = ''; cancelledAt = 0; loggedBucket = -1;
        const mine = token;
        say(`Downloading version ${state.latest}`);
        probe();
        let started;
        try { started = Promise.resolve(autoUpdater.downloadUpdate(mine)); } catch (err) { started = Promise.reject(err); }
        const stuck = new Promise((_, reject) => { abortDownload = reject; });
        downloading = Promise.race([started, stuck])
            .then(() => { state.phase = 'downloaded'; state.downloadedVersion = state.latest; state.progress = { ...(state.progress || {}), percent: 100 }; return status(); })
            .catch(err => {
                if (mine.cancelled && stalled) { state.phase = 'available'; state.error = stallMessage; failedVersion = state.latest; say(`download failed: ${stallMessage}`); throw new Error(state.error); }
                if (mine.cancelled) { state.phase = 'available'; throw Object.assign(new Error('The download was stopped for a game; it goes on later'), { code: 'PAUSED' }); }
                state.phase = 'available';
                state.error = (err && err.message) || String(err);
                failedVersion = state.latest;
                say(`download failed: ${state.error}`);
                throw err;
            })
            .finally(() => { downloading = null; abortDownload = null; if (token === mine) token = null; });
        return downloading;
    }

    // A game is starting: stop a download (taken up again when the game ends, see watch(), or at the next check)
    function pause() {
        if (!downloading || !token) return false;
        state.pausedForGame = true;
        say('Download stopped while a game runs');
        token.cancel();
        return true;
    }

    // Every few seconds: stop the download while a game runs, take it up again once it ends
    function tick() {
        if (downloading && token && !isBusy()) {
            const idle = now() - lastProgressAt;
            if (!stalled && idle > (gotData ? STALL_MS : FIRST_BYTE_MS)) {
                stalled = true;
                stallMessage = gotData
                    ? 'The download stopped (no data for 90 seconds). Press Download to try again, or download it by hand.'
                    : 'The download did not start (no answer for 30 seconds). Press Download to try again, or download it by hand.';
                say(`Download ${gotData ? 'stalled' : 'never started'}: no data for ${Math.round(idle / 1000)} s; cancelling`);
                cancelledAt = now();
                token.cancel();
                return;
            }
            // the cancel did not end it (the request is hung): drop the download here so the screen is not stuck
            if (stalled && cancelledAt && now() - cancelledAt > FORCE_MS && abortDownload) {
                say('The cancel did not end the download; giving up on it');
                const abort = abortDownload; abortDownload = null;
                abort(new Error(stallMessage));
                return;
            }
        }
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

    // A quick look at what GitHub answers for the installer address (status and time, no body), written to the debug log
    async function probe() {
        const url = downloadUrl();
        if (!fetchImpl || !url) return;
        const t0 = Date.now();
        const hostOf = u => { try { return new URL(u).host; } catch { return '?'; } };
        try {
            const head = await fetchImpl(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10000) });
            const where = head.headers.get('location');
            note(`probe ${hostOf(url)}: HTTP ${head.status} in ${Date.now() - t0} ms${where ? ` -> ${hostOf(where)}` : ''}`);
            if (where) {
                const t1 = Date.now();
                const r = await fetchImpl(where, { headers: { range: 'bytes=0-0' }, signal: AbortSignal.timeout(10000) });
                note(`probe ${hostOf(where)}: HTTP ${r.status} in ${Date.now() - t1} ms (${r.headers.get('content-length') || '?'} bytes of ${r.headers.get('content-range') || '?'})`);
                try { await r.arrayBuffer(); } catch { /* only the answer matters */ }
            }
        } catch (err) {
            note(`probe failed after ${Date.now() - t0} ms: ${(err && err.name) || ''} ${(err && err.message) || err}`);
        }
    }

    // Everything worth sending when an update does not work: versions, state, the last events
    function debugLog() {
        const head = [
            `Emulator Menu update log (${new Date(now()).toISOString()})`,
            `version ${currentVersion} (${kind}) on ${process.platform} ${process.arch}, Electron ${process.versions.electron || '-'}, Node ${process.versions.node}`,
            `phase ${state.phase}; latest ${state.latest || '-'}; downloaded ${state.downloadedVersion || '-'}; paused for game ${state.pausedForGame}`,
            `progress ${state.progress ? JSON.stringify(state.progress) : '-'}; last checked ${state.lastChecked ? new Date(state.lastChecked).toISOString() : '-'}`,
            `error: ${state.error || '-'}`,
            `installer: ${downloadUrl() || '-'}`,
            '---'
        ];
        return head.concat(events.length ? events : ['(no events yet)']).join('\n');
    }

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
            say(`Kept the current version as ${previous}`);
        }
        state.phase = 'installing';
        say(`Installing version ${state.latest}`);
        try {
            await quitAndInstall();
        } catch (err) {
            state.phase = 'downloaded';
            throw err;
        }
        return { installing: true, version: state.latest, previous };
    }

    return { kind: () => kind, busy: () => !!isBusy(), note, debugLog, status, check, download, install, pause, tick, watch, stop, releaseUrl, supported };
}

module.exports = { createPackagedUpdater, detectKind, plainNotes, KINDS };
