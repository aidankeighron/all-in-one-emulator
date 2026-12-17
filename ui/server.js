const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const config = require('./lib/config');
const platformLib = require('./lib/platform');
const { createRunner } = require('./lib/runner');
const roms = require('./lib/roms');
const hotkey = require('./lib/hotkey');
const wiimoteLib = require('./lib/wiimote');
const wiimoteAccessLib = require('./lib/wiimoteaccess');
const dolphinLog = require('./lib/dolphinlog');
const updaterLib = require('./lib/updater');
const packagedUpdaterLib = require('./lib/packagedupdater');
const admin = require('./lib/admin');
const audioLib = require('./lib/audio');
const cecLib = require('./lib/cec');
const idleLib = require('./lib/idle');
const procs = require('./lib/procs');
const controllers = require('./lib/controllers');
const inputconfig = require('./lib/inputconfig');
const artwork = require('./lib/artwork');
const sounds = require('./lib/sounds');
const { createManager, SaveError } = require('./lib/saves/manager');
const saveAdapters = require('./lib/saves/adapters');
const ryujinxTune = require('./lib/ryujinxtune');
const library = require('./lib/library');
const bluetoothLib = require('./lib/bluetooth');
const mappingsLib = require('./lib/mappings');
const playersLib = require('./lib/players');
const joycondLib = require('./lib/joycond');
const systemLib = require('./lib/system');
const wifiLib = require('./lib/wifi');
const validate = require('./lib/validate');
const { ValidationCache } = require('./lib/validation-cache');
const fsbrowse = require('./lib/fsbrowse');
const { createImporter } = require('./lib/importer');
const { createFfmpeg } = require('./lib/video/ffmpeg');
const { createProber } = require('./lib/video/probe');
const { createStreamer } = require('./lib/video/stream');
const { createSubs } = require('./lib/video/subs');
const { createJobQueue } = require('./lib/video/jobs');
const { createVideoRoutes } = require('./lib/video/routes');
const { installFfmpeg } = require('./lib/video/ffmpeginstall');
const fixitLib = require('./lib/fixit');
const { createMedia } = require('./lib/media/routes');
const { createSupervisor: createNetdSupervisor } = require('./lib/netd/supervisor');
const { createDevices } = require('./lib/devices');
const { createDeviceRoutes } = require('./lib/devices-routes');
const { createDownloads } = require('./lib/downloads');
const { createNetSync } = require('./lib/netsync');
const keysLib = require('./lib/keys');
const { createKeysRoutes } = require('./lib/keys-routes');
const { createKeyVault } = require('./lib/keyvault');
const { createTmdb } = require('./lib/media/tmdb');
const { serveFile } = require('./lib/serve');
const { createJournal } = require('./lib/importer/journal');
const { createSafeMover } = require('./lib/importer/safemove');
const { createDaemonBridge } = require('./lib/daemon-bridge');
const inputconfigVirtual = require('./lib/inputconfig-virtual');
const buildInfo = require('./lib/build-info');

const { buildCategories } = require('./lib/categories');
const { createItemStore } = require('./lib/items');
const { createItemState } = require('./lib/itemstate');
const { createHashCache, createFullHashQueue } = require('./lib/contenthash');
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'emulators.json'), 'utf8'));
const emulatorsById = new Map(manifest.emulators.map(e => [e.id, e]));
const emulatorsByFolder = roms.folderMap(manifest);

// Linux starts emulators from Flatpak; Windows starts the program it finds (or you point it at)
const runner = createRunner({ getPaths: config.getEmulatorPaths, getUrls: config.getEmulatorUrls, emulatorsDir: config.emulatorsDir });
const platformCtx = {
    platform: runner.platform,
    home: os.homedir(),
    env: process.env,
    menuDir: path.dirname(config.configFile),
    exePath: id => runner.exePath(emulatorsById.get(id))
};

const contentTypes = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.js': 'text/javascript',
    '.woff2': 'font/woff2'
};

// ---------- State ----------

let importing = null;   // in-flight ROM import
let current = null;     // running game {emulator, path, slotId, paused, frozenPids}
let restarting = false; // the game is being stopped so it can start again (new controllers)
let pauseHook = () => {};   // told when the pause menu should come up or go away (the app window raises itself)
let restartHook = null;     // the app: start again on the code on disk (after an update)
let packagedUpdater = null; // an installed copy (installer, AppImage, portable): updates from GitHub Releases (lib/packagedupdater.js)
let activityHook = () => {};    // the app: a controller was used (kiosk mode brings the menu to the front)
let mediaPlayingHook = () => {}; // the app: a movie started or stopped playing (keeps the screen awake while one does)
let lastError = null;   // last failed launch, shown once in the UI
const jobs = new Map(); // emulator install/uninstall jobs
let nextJob = 1;
let lastSetup = [];     // result of the last controller setup, per emulator
let art = null;         // artwork cache for the current ROMs folder
let gamesById = new Map();

// Save slots and cloud saves (see lib/saves)
const slotAdapters = saveAdapters.create(platformCtx);
const validationCache = new ValidationCache({
    cacheFile: config.validationCacheFile,
    validator: validate.defaultValidator
});
let startupValidation = null;

// Item model (see lib/items): stable ids, content keys, marks and last played
const hashCache = createHashCache({ file: path.join(config.itemsDir, 'hashes.json') });
const items = createItemStore({ dir: config.itemsDir, manifest, getRomsDir: () => config.getRomsDir(), getMediaDir: () => config.getMediaDir(), hashCache, log: console.log });
const itemState = createItemState({ file: path.join(config.itemsDir, 'state.json'), legacy: config, log: console.log });
const fullHashes = createFullHashQueue({ cache: hashCache, isBusy: () => isGameRunning() });

// Importer (see lib/importer): watched folders, review queue, safe moves into the library
const importJournal = createJournal(path.join(config.importDir, 'journal.jsonl'));
const importer = createImporter({
    manifest, dir: config.importDir, items, journal: importJournal,
    getRomsDir: () => config.getRomsDir(), getMediaDir: () => config.getMediaDir(),
    mover: createSafeMover({ journal: importJournal, log: console.log }),
    isBusy: () => isGameRunning(),
    findDuplicate: async (c, hashFile) => {
        // only files of the same size can be the same file, so only those library games are hashed
        const romsDir = config.getRomsDir();
        for (const rec of items.list()) {
            if (rec.root !== 'games' || rec.size !== c.size) continue;
            const abs = path.join(romsDir, ...rec.path.split('/'));
            const [a, b] = await Promise.all([hashFile(c.source), rec.sha256 ? rec.sha256 : hashFile(abs)]);
            if (a === b) return { itemId: rec.id, sha256: a };
        }
        return null;
    }
});
importer.recover().catch(err => console.error(`[IMPORT] recovery failed: ${err.message}`));

// Movies and shows (see lib/media)
const tmdb = createTmdb({ getKey: () => config.getTmdbKey(), cacheDir: path.join(path.dirname(config.configFile), 'media-meta'), isBusy: () => isGameRunning(), log: console.log });
const media = createMedia({ items, itemState, tmdb, config, onPlaying: playing => mediaProgress(playing), sendJson: (...a) => sendJson(...a), readJson: (...a) => readJson(...a), log: console.log });

const fixit = fixitLib.createFixit({ checks: [
    { id: 'ffmpeg', title: 'ffmpeg', run: async () => { const f = await ffmpegTool.find(); return fixitLib.ffmpegCheck({ found: !!f, version: f && f.version, source: f && f.source, platform: process.platform, hint: manifest.tools.ffmpeg.linux.hint }); } },
    { id: 'h264-encoder', title: 'Video converter', run: async () => { const f = await ffmpegTool.find(); return fixitLib.encoderCheck({ found: !!f, encoders: f ? await ffmpegTool.encoders() : [] }); } },
    { id: 'video-decode', title: 'Direct playback', run: async () => fixitLib.decodeCheck({ caps: videoRoutes.getCaps() }) },
    { id: 'hdr', title: 'HDR movies', run: async () => { const f = await ffmpegTool.find(); return fixitLib.hdrCheck({ found: !!f, filters: f ? await ffmpegTool.filters() : new Set() }); } },
    // Network and keys checks never start netd by themselves: they read what is already known
    { id: 'netd', title: 'Device network helper', run: async () => { const st = netdSupervisor.status(); return fixitLib.netdCheck({ state: st.state, version: st.version, hasIdentity: netdSupervisor.hasIdentity(), locked: !!st.locked, binaryMissing: st.state === 'unavailable' }); } },
    { id: 'secrets', title: 'Device keys storage', run: async () => { const st = netdSupervisor.status(); return fixitLib.secretsCheck({ hasIdentity: netdSupervisor.hasIdentity(), wrapBackend: st.wrapBackend, modeOk: identityModeOk() }); } },
    { id: 'relay', title: 'Away from home', run: async () => { const n = await netFacts(); return fixitLib.relayCheck({ hasIdentity: n.hasIdentity, relays: n.settings && n.settings.relays, manualAddrs: n.settings && (n.settings.manualAddrs || []).length, peers: n.peers }); } },
    { id: 'peers', title: 'Other devices', run: async () => { const n = await netFacts(); return fixitLib.peersCheck({ hasIdentity: n.hasIdentity, peers: n.peers, sameLan: false }); } },
    { id: 'clock', title: 'Clock', run: async () => { const n = await netFacts(); return fixitLib.clockCheck({ hasIdentity: n.hasIdentity, skewMs: n.skewMs, refused: n.clockRefused }); } },
    { id: 'keys', title: 'Switch keys', run: async () => fixitLib.keysCheck({ status: await keysFacts() }) },
    { id: 'firmware', title: 'Switch firmware', run: async () => fixitLib.firmwareCheck({ status: await keysFacts() }) }
] });
function identityModeOk() {
    if (process.platform === 'win32') return true;
    try { return (fs.statSync(path.join(path.dirname(config.configFile), 'identity', 'device.json')).mode & 0o077) === 0; } catch { return true; }
}
async function netFacts() {
    const st = netdSupervisor.status();
    const out = { hasIdentity: netdSupervisor.hasIdentity(), settings: null, peers: [], skewMs: null, clockRefused: false };
    if (!out.hasIdentity || st.state !== 'running') return out;
    try { out.settings = await devices.settings(); } catch { /* unknown */ }
    try { const r = await devices.peers(); out.peers = Array.isArray(r) ? r : (r && r.peers) || []; } catch { /* unknown */ }
    return out;
}
async function keysFacts() {
    const ry = slotAdapters.get('ryujinx');
    return keysLib.status({ dataRoot: ry ? ry.dataRoot() : null, statusFile: keysStatusFile() });
}

// Video playback (see lib/video): ffmpeg lookup, probe, play plans, remux/transcode, subtitles, background jobs
const videoCacheBase = path.join(path.dirname(config.configFile), 'media-cache');
const ffmpegToolsDir = path.join(path.dirname(config.configFile), 'tools', 'ffmpeg');
const ffmpegTool = createFfmpeg({ toolsDir: ffmpegToolsDir, getOverrideDir: () => config.getFfmpegDir() || null });
const videoProber = createProber({ ffmpeg: ffmpegTool, cacheBase: videoCacheBase });
const videoJobs = createJobQueue({ isBusy: () => isGameRunning(), log: console.log });
const videoRoutes = createVideoRoutes({
    // media items arrive with S3; until then no id resolves
    resolve: async id => {
        const r = items.get(id);
        if (!r || r.root !== 'media') return null;
        const key = items.ensureContentKey ? await items.ensureContentKey(id) : r.contentKey;
        return key ? { abs: path.join(config.getMediaDir(), ...r.path.split('/')), contentKey: key, title: r.title } : null;
    },
    ffmpeg: ffmpegTool, prober: videoProber, streamer: createStreamer({ ffmpeg: ffmpegTool, log: console.log }),
    subs: createSubs({ ffmpeg: ffmpegTool, cacheBase: videoCacheBase }), jobs: videoJobs, cacheBase: videoCacheBase,
    serveFile: (...a) => serveFile(...a), sendJson: (...a) => sendJson(...a), readJson: (...a) => readJson(...a), log: console.log
});

// My devices (S5): the netd sidecar starts lazily, on the first /api/devices call (or when this device already has an identity)
let netdSecretWrap = null;
const netdSupervisor = createNetdSupervisor({
    configDir: path.dirname(config.configFile), name: os.hostname(), platform: process.platform, kind: 'desktop',
    projectRoot: path.resolve(__dirname, '..'), resourcesPath: process.resourcesPath,
    secretWrap: { get: async () => (netdSecretWrap ? netdSecretWrap.get() : { key: null, backend: null }) }
});
const devices = createDevices({ supervisor: netdSupervisor });
const sha256File = file => new Promise((resolve, reject) => {
    const h = require('crypto').createHash('sha256');
    fs.createReadStream(file).on('data', d => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
});
const netPaths = () => ({ romsDir: config.getRomsDir(), mediaDir: config.getMediaDir() });
const downloads = createDownloads({
    file: path.join(path.dirname(config.configFile), 'downloads.json'), devices, getPaths: netPaths, manifest, hashFile: sha256File,
    onPlaced: job => { console.log(`[DOWNLOADS] ${job.title || 'a file'} arrived`); netSync.scheduleServe(); }
});
const netSync = createNetSync({ devices, items, itemState, fullHashes, getPaths: netPaths });
itemState.setChangeHook(c => netSync.onLocalChange(c));
netdSupervisor.on('event', (name, data) => {
    if (name === 'state.apply') netSync.onEvent(name, data);
    else if (name.startsWith('transfer.')) downloads.onEvent(name, data).catch(() => {});
});
let netdGameSent = null;
netdSupervisor.on('ready', async () => {
    netdGameSent = null;
    try { await netSync.syncServe(); await netSync.catchUp(); } catch (e) { console.error(`[NETSYNC] ${e.message}`); }
    downloads.onNetdReady();
});
setInterval(() => {   // tell netd when a game runs, so downloads wait (and go on by themselves afterwards)
    if (!netdSupervisor.status().running) return;
    const on = !!isGameRunning();
    if (on === netdGameSent) return;
    netdGameSent = on;
    devices.gameRunning(on).catch(() => { netdGameSent = null; });
}, 3000).unref();
let appGameState = null;   // the app's game start/stop callback, given to start()
const keyVault = createKeyVault({
    devices, keys: keysLib, configDir: path.dirname(config.configFile), getDataRoot: () => (slotAdapters.get('ryujinx') ? slotAdapters.get('ryujinx').dataRoot() : null),
    statusFile: () => keysStatusFile(), isGameRunning: () => !!isGameRunning(), onKeysChanged: () => validationCache.clear(), notify: m => console.log(`[KEYS] ${m}`)
});
netdSupervisor.on('event', (name, data) => { if (name.startsWith('vault.')) keyVault.onEvent(name, data).catch(() => {}); });
const keysRoutes = createKeysRoutes({
    vault: keyVault,
    keys: keysLib, getDataRoot: () => (slotAdapters.get('ryujinx') ? slotAdapters.get('ryujinx').dataRoot() : null), statusFile: () => keysStatusFile(),
    homeSwitchDir: path.join(os.homedir(), '.switch'), isGameRunning: () => !!isGameRunning(),
    onKeysChanged: () => validationCache.clear(),
    openRyujinxInstaller: p => openEmulator('ryujinx', (...a) => appGameState && appGameState(...a), ['--install-firmware', p], path.dirname(p)),
    sendJson: (...a) => sendJson(...a), readJson: (...a) => readJson(...a)
});
const deviceRoutes = createDeviceRoutes({ devices, downloads, sendJson: (...a) => sendJson(...a), readJson: (...a) => readJson(...a) });

/** Catalog entries from paired devices that this device does not have yet, as tiles. */
async function remoteDeviceTiles(records, installed) {
    if (!netdSupervisor.status().running) return [];
    let catalog;
    try { catalog = await Promise.race([devices.catalog(), new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 1500))]); } catch { return []; }
    const have = new Set();
    for (const r of items.list()) { if (r.sha256) have.add(r.sha256); if (r.contentKey) have.add(r.contentKey); }
    const queued = new Set(downloads.list().filter(j => j.state === 'queued' || j.state === 'active').map(j => j.sha256));
    const out = [];
    for (const e of catalog) {
        if (have.has(e.sha256) || have.has(e.contentKey)) continue;
        if (e.kind !== 'game' && e.kind !== 'movie') continue;     // episodes arrive with their show later
        const fileName = e.kind === 'game' ? (e.game && e.game.fileName) : (e.media && e.media.fileName);
        const online = (e.sources || []).filter(x => x.online);
        out.push({
            id: `dev-${e.sha256.slice(0, 16)}`, itemId: `dev-${e.sha256.slice(0, 16)}`, title: e.title, kind: e.kind, categoryId: e.categoryId,
            console: e.kind === 'game' ? ((e.game && e.game.console) || e.categoryId) : e.categoryId, emulator: e.game ? e.game.emulator : null,
            remote: true, deviceTile: true, sha256: e.sha256, size: e.size, fileName, sources: e.sources || [], online: online.length > 0,
            downloading: queued.has(e.sha256), installed: e.game ? installed.has(e.game.emulator) : true, art: null, path: null
        });
    }
    return out;
}

/**
 * Runs static ROM validation for the current library and optionally clears prior cached entries first.
 * @param {{ clearCache?: boolean }} [options]
 * @returns {Promise<{ romsDir: string, scanned: Array<any>, validations: Map<string, any> }>}
 */
async function validateLibrary({ clearCache = false } = {}) {
    if (clearCache) {
        validationCache.clear();
    }
    const romsDir = config.getRomsDir();
    const scanned = roms.scanGames(romsDir, manifest);
    const ryujinxAdapter = slotAdapters.get('ryujinx');
    const ryujinxDataRoot = ryujinxAdapter ? ryujinxAdapter.dataRoot() : undefined;
    const validations = await validationCache.validateGames(romsDir, scanned, { ryujinxDataRoot });
    return { romsDir, scanned, validations };
}
const saves = createManager({
    dir: path.join(path.dirname(config.configFile), 'saves'),
    adapters: slotAdapters,
    getCloud: config.getCloud,
    getToken: config.getCloudToken,
    log: console.log
});
// Game library sharing (see lib/library): this computer as a host, and another computer's games shown here
const share = library.createShareServer({
    getKey: () => config.getLibrary().sharing.key,
    getRomsDir: () => config.getRomsDir(),
    manifest,
    name: () => config.getCloud().deviceName || os.hostname(),
    log: console.log
});
let remote = { index: null, at: 0, failedAt: 0, error: null };
let download = null;   // the one game being downloaded: {game, state, received, total, bytesPerSec, message, controller}

try { remote.index = JSON.parse(fs.readFileSync(config.libraryCacheFile, 'utf8')); } catch { /* nothing cached yet */ }

// The other computer's game list: fresh if it can be had quickly, otherwise what was last seen
async function remoteIndex({ maxAgeMs = 60000, timeoutMs = 2500, force = false } = {}) {
    const { address, key } = config.getLibrary().remote;
    if (!address || !key) { remote.error = null; return null; }
    const age = Date.now() - remote.at;
    if (!force && remote.index && age < maxAgeMs) return remote.index;
    if (!force && Date.now() - remote.failedAt < 30000) return remote.index;
    try {
        remote.index = { ...await library.fetchIndex({ address, key, manifest, timeoutMs }), address };
        remote.at = Date.now();
        remote.error = null;
        fs.mkdirSync(path.dirname(config.libraryCacheFile), { recursive: true });
        fs.writeFileSync(config.libraryCacheFile, JSON.stringify(remote.index));
    } catch (err) {
        remote.failedAt = Date.now();
        remote.error = { code: err.code, message: err.message };
    }
    return remote.index && remote.index.address === address ? remote.index : null;
}

async function applyShareSettings() {
    const { sharing } = config.getLibrary();
    await share.stop();
    if (!sharing.enabled || !sharing.key) return null;
    try { await share.start(sharing.port); return null; } catch (err) { return err.message; }
}

function startDownload(game) {
    const { address, key } = config.getLibrary().remote;
    const controller = new AbortController();
    download = { game: { path: game.path, title: game.title, size: game.size }, state: 'running', received: 0, total: game.size, bytesPerSec: 0, message: '', controller };
    const job = download;
    library.downloadGame({
        address, key, game, romsDir: config.getRomsDir(), manifest, signal: controller.signal,
        onProgress: p => { job.received = p.received; job.total = p.total; job.bytesPerSec = p.bytesPerSec; }
    }).then(() => { job.state = 'done'; console.log(`[LIBRARY] downloaded ${game.path}`); })
      .catch(err => { job.state = err.code === 'CANCELLED' ? 'cancelled' : 'error'; job.message = err.message; console.error(`[LIBRARY] ${game.path}: ${err.message}`); });
}

const downloadSnapshot = () => download && ({ path: download.game.path, title: download.game.title, state: download.state, received: download.received, total: download.total, bytesPerSec: download.bytesPerSec, message: download.message });

let launching = false;   // a launch is in progress (checking the emulator, downloading the save) but the game has not started yet

function findGame(relPath) {
    return roms.scanGames(config.getRomsDir(), manifest).find(g => g.path === relPath) || null;
}

// Shows a failed save operation to the menu as {error, message}
function saveFailure(err) {
    const known = err instanceof SaveError || ['NO_GIT', 'OFFLINE', 'AUTH', 'FIRST_RUN'].includes(err.code);
    return { status: known ? 409 : 500, body: { error: err.code || 'failed', message: err.message } };
}

function artworkFor(romsDir) {
    if (!art || art.romsDir !== romsDir) {
        art = { romsDir, ...artwork.create({ cacheDir: config.artworkDir, romsDir }) };
    }
    return art;
}

const mappings = mappingsLib.createStore(config.mappingsDir);

// joycond (Linux) joins two Joy-Cons into one controller in the system. Windows needs no helper: Dolphin and Ryujinx read Joy-Cons
// and Pro Controllers over Bluetooth themselves, motion included, and Ryujinx joins a left and a right Joy-Con by itself.
// (The menu used to offer BetterJoy there. Its virtual Xbox pads put a second program on every Joy-Con, which made the
// controls lag in games, swapped A and B in the menu and took the motion away from Dolphin. See forgetBetterJoy.)
const NO_HELPER = { supported: false, name: 'none', running: async () => false, status: async () => ({ supported: false }) };
const helper = runner.platform === 'win32' ? NO_HELPER : joycondLib.createJoycond({ log: console.log });
const bj = { running: false, job: null };
async function refreshHelper() {
    if (!helper.supported) return;
    try { bj.running = await helper.running(); } catch { bj.running = false; }
}

// Windows: a BetterJoy the menu installed before is stopped and its folder removed, once. (Its ViGEmBus driver is a part of
// Windows now and does nothing by itself; it is removed from Windows' "Installed apps" if wanted.)
function forgetBetterJoy() {
    if (runner.platform !== 'win32') return;
    const dir = path.join(config.emulatorsDir, 'betterjoy');
    if (!fs.existsSync(dir)) return;
    console.log('[CONTROLLERS] BetterJoy is no longer used: stopping it and removing the copy the menu installed');
    execFile('taskkill', ['/IM', 'BetterJoyForCemu.exe', '/F'], { windowsHide: true }, () => {
        setTimeout(() => {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { console.error(`[CONTROLLERS] ${err.message}`); }
        }, 1500);
    });
    config.setJoyconHelper({ enabled: false });
}

// What is plugged in now, with any Switch controllers the person put together shown as one
const wiimoteReader = wiimoteLib.createReader();
const keepOrder = controllers.createOrder();
const daemonPort = Number(process.env.VIRTUALPAD_PORT) || 26780;
const daemonDsuPort = Number(process.env.VIRTUALPAD_DSU_PORT) || 26760;
const daemonBridge = createDaemonBridge({
    port: daemonPort,
    autoConnect: false,
    log: console.log
});
let homeOverlayRequestedAt = 0;

daemonBridge.client.on('home-button', () => {
    idle.controllerUsed();
    try { activityHook(); } catch { /* window closed */ }
    if (current && current.path) {
        togglePause();
    }
    else {
        homeOverlayRequestedAt = Date.now();
    }
});

daemonBridge.client.on('pause-combo', ({ held }) => {
    idle.controllerUsed();
    try { activityHook(); } catch { /* window closed */ }
    if (current && current.path) {
        padCombo(Boolean(held));
    }
});

daemonBridge.client.on('connected', () => {
    syncNow().catch(err => console.error(`[DAEMON] sync on connect failed: ${err.message}`));
});

daemonBridge.client.on('state', () => {
    if (!current || !current.path) {
        syncNow().catch(err => console.error(`[DAEMON] sync on state failed: ${err.message}`));
    }
});

// The held menu buttons of each controller, straight from the daemon (MenuInput events), for the pause menu window.
// On Windows the browser Gamepad API only feeds the window that has the focus, and a fullscreen game keeps the focus
// even while the pause window sits on top of it, so that window steers itself with these instead (see ui/index.html).
const daemonMenuPads = new Map();       // controllerId -> {id, slot, buttons}
const daemonMenuListeners = new Set();
function daemonMenuSnapshot() {
    return { daemon: !!daemonBridge.daemonConnected, pads: [...daemonMenuPads.values()] };
}
function publishDaemonMenu() {
    const snapshot = daemonMenuSnapshot();
    for (const listener of daemonMenuListeners) {
        try { listener(snapshot); } catch { /* a closed stream */ }
    }
}
daemonBridge.client.on('menu-input', ({ controllerId, slotIndex, buttons }) => {
    daemonMenuPads.set(controllerId, { id: controllerId, slot: slotIndex, buttons: [...buttons] });
    publishDaemonMenu();
});
daemonBridge.client.on('controller-disconnected', (controllerId) => {
    if (daemonMenuPads.delete(controllerId)) publishDaemonMenu();
});
daemonBridge.client.on('disconnected', () => { daemonMenuPads.clear(); publishDaemonMenu(); });
daemonBridge.client.on('connected', () => publishDaemonMenu());

const detectPads = () => {
    if (daemonBridge.daemonConnected) {
        return daemonBridge.detectControllers({ platform: runner.platform, merge: config.getJoyconPairs() });
    }
    return keepOrder(controllers.detect({ platform: runner.platform, merge: config.getJoyconPairs() }));
};

function realWiimoteMask(playersList, wiiRemotesCount) {
    const normalized = playersLib.normalize(playersList);
    return normalized.map((player, index) => {
        if (player.device === 'real') {
            return true;
        }
        return player.device === 'auto' && index < (wiiRemotesCount || 0);
    });
}

/**
 * Builds controller slot descriptions directly from virtualpad-daemon slot assignments
 * so UI players align 1:1 with the daemon's virtual controller slots.
 * @param {Array<Object>} list - Detected daemon controllers in legacy format
 * @param {{ players?: Array<Object>, wiiRemotes?: number }} settings - Stored player settings
 * @param {Object} profiles - Mapping profile store
 * @returns {{ slots: Array<Object>, roles: Object<string, string[]>, playerOf: Object<string, number>, waiting: Array<Object> }}
 */
function describeDaemonView(list, settings, profiles) {
    const normalizedPlayers = playersLib.normalize(settings.players);
    const wiiRemotes = settings.wiiRemotes || 0;
    const realMask = realWiimoteMask(normalizedPlayers, wiiRemotes);

    const resolveSlotProfile = (request, target, family) => {
        const requestedId = request[target];
        const explicit = requestedId && requestedId !== 'auto' ? profiles.get(requestedId) : null;
        if (explicit && explicit.target === target && explicit.family !== 'wiimote') {
            return explicit;
        }
        return profiles.get(mappingsLib.defaultFor(target, family))
            || profiles.get(mappingsLib.DEFAULT_PROFILE[target]);
    };

    const roles = {};
    const playerOf = {};
    const waiting = [];
    for (const controller of list) {
        roles[controller.id] = [];
    }

    const slots = normalizedPlayers.map((request, index) => {
        const assignedPad = list.find(controller => controller.pad && controller.assignedSlot === index) || null;
        if (assignedPad) {
            const family = mappingsLib.familyOf(assignedPad);
            const auto = {
                wii: mappingsLib.defaultFor('wii', family),
                gc: mappingsLib.defaultFor('gamecube', family),
                sw: mappingsLib.defaultFor('switch', family)
            };
            const wii = resolveSlotProfile(request, 'wii', family);
            const gc = resolveSlotProfile(request, 'gamecube', family);
            const sw = resolveSlotProfile(request, 'switch', family);
            const playerNumber = index + 1;
            roles[assignedPad.id] = [`Player ${playerNumber}`, `Wii: ${wii.name}`, `GameCube: ${gc.name}`, `Switch: ${sw.name}`];
            playerOf[assignedPad.id] = playerNumber;
            return { index, request, mode: 'pad', controller: assignedPad, missing: false, family, wii, gc, sw, auto };
        }
        if (realMask[index]) {
            const wiiRemoteProfile = profiles.get('wii-remote') || profiles.get(mappingsLib.DEFAULT_PROFILE.wii);
            waiting.push({
                id: `real-wiimote-${index + 1}`,
                player: index + 1,
                roles: [`Player ${index + 1}`, 'Real Wii Remote', 'Connects when a game starts: press 1 + 2']
            });
            return {
                index,
                request,
                mode: 'real',
                controller: null,
                missing: false,
                family: 'wiimote',
                wii: wiiRemoteProfile,
                gc: profiles.get(mappingsLib.DEFAULT_PROFILE.gamecube),
                sw: profiles.get(mappingsLib.DEFAULT_PROFILE.switch),
                auto: {
                    wii: 'wii-remote',
                    gc: mappingsLib.DEFAULT_PROFILE.gamecube,
                    sw: mappingsLib.DEFAULT_PROFILE.switch
                }
            };
        }
        return {
            index,
            request,
            mode: 'empty',
            controller: null,
            missing: false,
            family: 'generic',
            wii: profiles.get(mappingsLib.DEFAULT_PROFILE.wii),
            gc: profiles.get(mappingsLib.DEFAULT_PROFILE.gamecube),
            sw: profiles.get(mappingsLib.DEFAULT_PROFILE.switch),
            auto: { ...mappingsLib.DEFAULT_PROFILE }
        };
    });

    for (const controller of list) {
        if (!controller.adapter && !roles[controller.id].length) {
            roles[controller.id] = ['Unassigned to a virtual slot'];
        }
    }

    return { slots, roles, playerOf, waiting };
}

function describePadsView(list) {
    const settings = { players: config.getPlayers(), wiiRemotes: config.getWiiRemotes() };
    if (daemonBridge.daemonConnected) {
        return describeDaemonView(list, settings, mappings);
    }
    return inputconfig.describe(list, settings, mappings);
}

// Writes the controller settings of one emulator (or all installed ones) from what is plugged in now
// The last problem lines in the emulator's own log file (Ryujinx keeps one per run), for a game that closed right away
// Ryujinx writes its logs under the data folder it was started with: the save slot's own folder when a slot was played
function emulatorLogTail(emu, slotRoot = null) {
    try {
        if (emu.id !== 'ryujinx') return [];
        const dirs = [slotRoot && path.join(slotRoot, 'Logs'), path.join(slotAdapters.get('ryujinx').dataRoot(), 'Logs')].filter(Boolean);
        const dir = dirs.find(d => fs.existsSync(d));
        if (!dir) return [];
        const newest = fs.readdirSync(dir).filter(n => /\.log$/i.test(n)).map(n => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs })).sort((a, b) => b.t - a.t)[0];
        if (!newest || Date.now() - newest.t > 60000) return [];
        const lines = fs.readFileSync(path.join(dir, newest.n), 'utf8').split('\n').map(l => l.trim()).filter(Boolean);
        const bad = lines.filter(l => /error|exception|fatal|crash|fail/i.test(l));
        return (bad.length ? bad : lines).slice(-12);
    } catch { return []; }
}

// The newest Ryujinx log of the last minute, last 200 KB (for the key/firmware messages in lib/keys.js)
function ryujinxLogText(slotRoot = null) {
    try {
        const dirs = [slotRoot && path.join(slotRoot, 'Logs'), path.join(slotAdapters.get('ryujinx').dataRoot(), 'Logs')].filter(Boolean);
        const dir = dirs.find(d => fs.existsSync(d));
        if (!dir) return '';
        const newest = fs.readdirSync(dir).filter(n => /\.log$/i.test(n)).map(n => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs })).sort((a, b) => b.t - a.t)[0];
        if (!newest || Date.now() - newest.t > 60000) return '';
        const file = path.join(dir, newest.n), size = fs.statSync(file).size, len = Math.min(size, 200 * 1024);
        const fd = fs.openSync(file, 'r');
        try { const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, size - len); return buf.toString('utf8'); } finally { fs.closeSync(fd); }
    } catch { return ''; }
}
const keysStatusFile = () => path.join(path.dirname(config.configFile), 'keys-status.json');

let autoRetried = null;          // the game the menu already started a second time after a quick close (never loops)
const skipSetup = new Set();      // emulators whose controller settings are left alone for the next start (see the quick-exit check)
// Emulators whose controller settings changed while they were running: written once the game ends. A running emulator's files
// are left alone (Dolphin writes its own settings back when it closes, and neither emulator reads them again while it runs).
const pendingSetup = new Set();

// What a running game was started with, per player: which controller (or real Wii Remote) and which mappings. When this
// differs from what the players are now, the game has to start again to use it; when it is the same (a controller that
// dropped out and came back, a real Wii Remote connecting) the emulator picks it up by itself.
function controllerPlan(emulatorId, game = null) {
    if (daemonBridge.daemonConnected) {
        const players = playersLib.normalize(config.getPlayers());
        const realMask = realWiimoteMask(players, config.getWiiRemotes());
        const field = emulatorId === 'ryujinx' ? ['sw'] : game === 'wii' ? ['wii'] : game === 'gamecube' ? ['gc'] : ['wii', 'gc'];
        const dolphin = emulatorId !== 'ryujinx';
        return JSON.stringify(players.map((player, index) => {
            if (dolphin && game !== 'gamecube' && realMask[index]) {
                return ['real'];
            }
            if (dolphin && game === 'gamecube' && realMask[index]) {
                return ['none'];
            }
            return ['virtual', ...field.map(f => player[f])];
        }));
    }
    const view = inputconfig.describe(detectPads(), { players: config.getPlayers(), wiiRemotes: config.getWiiRemotes() }, mappings);
    const field = emulatorId === 'ryujinx' ? ['sw'] : game === 'wii' ? ['wii'] : game === 'gamecube' ? ['gc'] : ['wii', 'gc'];
    // Dolphin: a real Wii Remote has nothing to map (one that drops out and comes back is the same plan)
    const dolphin = emulatorId !== 'ryujinx';
    return JSON.stringify(view.slots.map(s => {
        if (dolphin && game !== 'gamecube' && s.mode === 'real') return ['real'];
        if (dolphin && game === 'gamecube' && s.mode !== 'pad') return ['none'];      // Wii Remotes play no part in a GameCube game
        return [s.mode, s.controller ? playersLib.padKey(s.controller) : null, ...field.map(f => s[f] && s[f].id)];
    }));
}

// game: the console of the game that is about to start (Dolphin: 'wii' or 'gamecube'), see inputconfig's writeDolphin
function setupControllers(emulatorIds, { game = null } = {}) {
    const running = current && current.path ? current.emulator : null;
    if (running && emulatorIds.includes(running)) {
        pendingSetup.add(running);
        emulatorIds = emulatorIds.filter(id => id !== running);
    }
    if (daemonBridge.daemonConnected) {
        const playersList = config.getPlayers();
        const realWiimotes = realWiimoteMask(playersList, config.getWiiRemotes());
        const detectedPads = detectPads();
        const daemonSlots = daemonBridge.getSlots();
        const connectedSlots = [0, 1, 2, 3].map(index => (
            Boolean(daemonSlots[index] && daemonSlots[index].active)
            || detectedPads.some(pad => pad.pad && pad.assignedSlot === index)
        ));
        const playerFamilies = [0, 1, 2, 3].map((index) => {
            const assigned = detectedPads.find(pad => pad.pad && pad.assignedSlot === index);
            if (!assigned) {
                return 'generic';
            }
            return mappingsLib.familyOf(assigned) === 'nintendo' ? 'nintendo' : 'generic';
        });
        const results = emulatorIds.map(id => {
            const result = inputconfigVirtual.apply(id, platformCtx, {
                activePlayers: playersLib.PLAYERS,
                realWiimotes,
                connectedSlots,
                playerFamilies,
                game: id === 'dolphin' ? game : null,
                dsuPort: daemonDsuPort,
                profiles: mappings,
                players: playersList
            });
            console.log(`[PADS:VIRTUAL] ${id}: ${result.status}${result.message ? ` (${result.message})` : ''}`);
            return result;
        });
        lastSetup = [...lastSetup.filter(r => !emulatorIds.includes(r.emulator)), ...results];
        return results;
    }
    const connected = detectPads();
    const results = emulatorIds.map(id => {
        const result = inputconfig.apply(id, connected, { ...platformCtx, wiiRemotes: config.getWiiRemotes(), game: id === 'dolphin' ? game : null, players: config.getPlayers(), profiles: mappings, joyconsSplit: config.getJoyconPairs().splits.length > 0 });
        console.log(`[PADS] ${id}: ${result.status}${result.message ? ` (${result.message})` : ''}`);
        return result;
    });
    lastSetup = [...lastSetup.filter(r => !emulatorIds.includes(r.emulator)), ...results];
    return results;
}

function processRoms() {
    if (!importing) {
        importing = roms.processRoms(config.getRomsDir(), manifest)
            .catch(err => ({ ok: false, lines: [err.message] }))
            .finally(() => { importing = null; });
    }
    return importing;
}

async function emulatorStates() {
    const available = await runner.available();
    const list = await Promise.all(manifest.emulators.map(async e => ({
        id: e.id,
        name: e.name,
        description: e.description,
        folders: e.folders,
        installed: available && await runner.isInstalled(e),
        path: runner.exePath(e),                         // Windows: where its program was found
        download: (e.windows && e.windows.download) || null,
        installable: runner.canInstall(e),               // Windows: the menu can download and unpack it
        menuInstalled: runner.menuInstalled(e)
    })));
    // "flatpak" is true when emulators can be installed or found at all (always on Windows)
    return { flatpak: available, platform: runner.platform, manual: runner.manual, emulatorsDir: config.emulatorsDir, emulators: list };
}

function startJob(emu, action) {
    const id = String(nextJob++);
    const job = { id, emulator: emu.id, action, state: 'running', lines: [] };
    jobs.set(id, job);
    const onLine = line => { job.lines = [...job.lines, line].slice(-15); };
    (action === 'install' ? runner.install(emu, onLine) : runner.uninstall(emu, onLine))
        .then(code => { job.state = code === 0 ? 'done' : 'error'; });
    return job;
}

// ---------- Launching ----------

/**
 * Returns SDL2 isolation environment variables when virtualpad-daemon owns physical controllers.
 * @returns {Object<string, string>|undefined} Environment overrides for emulator processes, or undefined
 */
function virtualLaunchEnvironment() {
    if (!daemonBridge.daemonConnected) {
        return undefined;
    }
    return {
        SDL_JOYSTICK_HIDAPI: '0',
        SDL_JOYSTICK_HIDAPI_JOY_CONS: '0',
        SDL_JOYSTICK_HIDAPI_SWITCH: '0',
        SDL_GAMECONTROLLER_IGNORE_DEVICES_EXCEPT: '0x045E/0x028E'
    };
}

async function launchGame(relPath, slotId, onGameState) {
    if (current || launching) return { status: 409, body: { error: 'busy', message: 'A game is already running' } };
    launching = true;   // held for the whole launch, so a second click can't start another one
    if (packagedUpdater) packagedUpdater.pause();   // no update download while a game runs (taken up again after)
    try {
        return await startGame(relPath, slotId, onGameState);
    } finally {
        launching = false;
    }
}

async function startGame(relPath, slotId, onGameState) {

    const romsDir = config.getRomsDir();
    const abs = path.resolve(romsDir, relPath || '');
    if (!relPath || !abs.startsWith(romsDir + path.sep)) {
        return { status: 400, body: { error: 'invalid', message: 'Invalid ROM path' } };
    }
    if (!fs.existsSync(abs)) {
        return { status: 404, body: { error: 'missing', message: `“${path.basename(abs)}” is not in the ROMs folder any more (renamed or moved?). The list has been refreshed.` } };
    }
    const folder = path.relative(romsDir, abs).split(path.sep)[0].toLowerCase();
    const emu = emulatorsByFolder.get(folder);
    if (!emu) return { status: 400, body: { error: 'invalid', message: `No emulator for folder "${folder}"` } };

    if (!await runner.isInstalled(emu)) {
        return { status: 409, body: { error: 'not_installed', emulator: emu.id, message: `${emu.name} ${runner.manual ? 'was not found. Locate it in Settings' : 'is not installed'}` } };
    }

    await runner.grantAccess(emu, romsDir);
    const game = findGame(relPath);
    // Reclaim any settings edited in a previous run inside this save slot (such as Ryujinx Handheld/Docked toggle)
    // before generating controller configs, so setupControllers inspects the up-to-date Config.json.
    if (slotId && game && slotAdapters.has(emu.id) && slotAdapters.get(emu.id).settle) {
        try {
            slotAdapters.get(emu.id).settle(slotAdapters.get(emu.id).slotRoot(slotId));
        }
        catch {
            // Safe to ignore if slot has not been initialized yet.
        }
    }
    // Dolphin plays Wii and GameCube games: each gets only its own console's controllers
    const gameConsole = emu.id === 'dolphin' && ['wii', 'gamecube'].includes(folder) ? folder : null;
    if (config.getAutoControllers() && !skipSetup.delete(emu.id)) setupControllers([emu.id], { game: gameConsole });
    // Before the save slot copies Ryujinx's settings (Windows): the slot then starts with them too
    if (emu.id === 'ryujinx' && config.getSwitchTuning()) {
        const tuned = ryujinxTune.apply(slotAdapters.get('ryujinx').dataRoot());
        if (tuned.length) console.log(`[LAUNCH] Ryujinx settings for smoother play: ${tuned.join(', ')}`);
    }
    if (emu.id === 'dolphin' && gameConsole !== 'gamecube' && runner.platform === 'linux') {
        dolphinLog.enable(platformCtx);
        await wiimoteReport();
    }
    let args = emu.args.map(a => a === '{rom}' ? abs : a);

    // Pick the save slot: make this computer's copy current, then start the emulator on that slot's own data
    let slot = null;
    if (slotId && game && slotAdapters.has(emu.id)) {
        try {
            const prep = await saves.prepare(game, slotId);
            if (prep.conflict) return { status: 409, body: { error: 'conflict', ...prep.conflict } };
            args = [...slotAdapters.get(emu.id).args(prep.slotRoot), ...args];
            slot = { game, id: slotId };
        } catch (err) {
            console.error(`[SAVES] ${err.message}`);
            return saveFailure(err);
        }
    }
    console.log(`[LAUNCH] ${emu.name}: ${abs}${slot ? ` (slot ${slot.id})` : ''}`);

    current = { emulator: emu.id, path: relPath, emu, game: gameConsole, slotId: slot ? slot.id : null, paused: false, frozenPids: [], plan: controllerPlan(emu.id, gameConsole) };
    pendingSetup.delete(emu.id);
    lastError = null;
    const started = Date.now();
    const stopWatching = process.env.EMU_NO_HOTKEY ? () => {} : hotkey.start(togglePause, { holdMs: config.getPauseHold() * 1000 });
    if (runner.platform === 'win32') procs.winFreezer();      // ready before a pause needs it
    if (emu.id === 'dolphin') wiimoteReader.hold(true);       // the Wii Remotes are Dolphin's while it plays
    // Whatever goes wrong after a game (a crash leaves odd state), the menu is told it ended and comes back
    const afterGame = (code, stderr) => {
        try { ended(code, stderr); } catch (err) {
            console.error(`[LAUNCH] after ${emu.name} closed: ${err.stack || err.message}`);
            current = null;
            if (onGameState) onGameState(false);
        }
    };
    const ended = (code, stderr) => {
        stopWatching();
        wiimoteReader.hold(false);
        if (emu.id === 'dolphin' && gameConsole !== 'gamecube') {
            const lines = dolphinLog.wiimoteLines(platformCtx, started);
            if (lines.length) console.log(`[DOLPHIN] Wii Remote lines from Dolphin's log:\n${lines.map(l => `[DOLPHIN]   ${l}`).join('\n')}`);
        }
        const wasPaused = !!(current && current.paused);
        const asked = !!(current && current.stopping);
        current = null;
        // Settings changed in the game (Ryujinx: full screen, docked mode, its own controller setup) were saved into the slot;
        // they go back to the emulator's real folder before anything else touches it, or the next start would undo them
        if (slot && slotAdapters.has(emu.id) && slotAdapters.get(emu.id).settle) {
            try {
                const back = slotAdapters.get(emu.id).settle(slotAdapters.get(emu.id).slotRoot(slot.id));
                if (back.length) console.log(`[SAVES] ${emu.name} settings kept: ${back.join(', ')}`);
            } catch (err) { console.error(`[SAVES] ${emu.name} settings: ${err.message}`); }
        }
        // Controller changes made during the game go into the emulator's files now that it has closed
        if (pendingSetup.delete(emu.id)) setupControllers([emu.id], { game: gameConsole });
        let keysProblem = null;
        if (emu.id === 'ryujinx') {      // remember the firmware version and any key problem Ryujinx's own log reported
            try { keysProblem = keysLib.noteLog({ statusFile: keysStatusFile(), text: ryujinxLogText(slot && slotAdapters.has(emu.id) ? slotAdapters.get(emu.id).slotRoot(slot.id) : null) }); } catch { /* the log is a bonus */ }
        }
        let quickUndone = false;
        if (!asked && Date.now() - started < 8000) {
            // It ended by itself right after starting. If the menu had just changed its controller settings, put them back
            // (and leave them alone next time) in case they are what it could not start with.
            const logTail = emulatorLogTail(emu, slot && slotAdapters.has(emu.id) ? slotAdapters.get(emu.id).slotRoot(slot.id) : null);
            const tail = ((logTail.length ? logTail : (stderr || '').trim().split('\n')).slice(-3)).join(' | ');
            if (logTail.length) console.error(`[LAUNCH] ${emu.name} log:\n${logTail.join('\n')}`);
            const undone = !daemonBridge.daemonConnected && inputconfig.restore(emu.id, platformCtx);
            if (undone) {
                skipSetup.add(emu.id);
                quickUndone = true;
            }
            if (keysProblem) lastError = `${keysProblem.message}`;
            else lastError = `${emu.name} closed right after starting (exit code ${code}${tail ? `: ${tail}` : ''}).${undone ? ' The menu had changed its controller settings, so it put them back the way they were and is starting the game again.' : ''}`;
            console.error(`[LAUNCH] ${lastError}`);
            if (stderr) console.error(`[LAUNCH] ${emu.name} stderr:\n${stderr}`);
        }
        // Closed right after starting with settings the menu had written: they are back as they were, so start it once more
        const retry = quickUndone && autoRetried !== relPath;
        if (retry) autoRetried = relPath;
        const again = restartTarget || (retry ? { path: relPath, slotId: slot ? slot.id : null } : null);
        if (retry) restarting = true;
        restartTarget = null;
        if (wasPaused) pauseHook(false);
        if (onGameState) onGameState(false);
        const saved = slot ? saves.finish(slot.game, slot.id).catch(err => console.error(`[SAVES] ${err.message}`)) : Promise.resolve();   // upload what was played
        if (again) {
            // Start the same game again, on the same save, now that the save is safe
            saved.then(() => launchGame(again.path, again.slotId, onGameState)).then(r => {
                if (r.status !== 200) lastError = r.body.message || 'Could not start the game again';
            }).finally(() => { restarting = false; });
        }
    };
    current.child = runner.launch(emu, args, afterGame, virtualLaunchEnvironment());
    const played = items.byPath('games', relPath);
    if (played) itemState.recordPlayed(played); else config.recordLastPlayed(relPath);   // no record yet: first launch right after adding the file
    if (onGameState) onGameState(true);
    return { status: 200, body: { status: 'launched', emulator: emu.id } };
}

// ---------- Pause menu ----------
// Back+Start held for 1.5s: freeze the game and bring up the menu's pause screen (resume, change controllers,
// restart, quit). Holding it again, or choosing Resume, continues the game.
let restartTarget = null;

async function pauseGame() {
    if (!current || !current.child || !current.path || current.paused) return;
    current.paused = true;
    console.log(`[PAUSE] ${current.emulator}`);
    try {
        const game = current;
        const pids = await procs.pidsFor(game.child, runner.platform === 'win32' ? null : game.emu.flatpak, undefined);
        // resumed (or quit) while the processes were being looked up: nothing to freeze any more
        if (current !== game || !game.paused) return;
        game.frozenPids = procs.freeze(pids, true) ? pids : [];
    } catch (err) { console.error(`[PAUSE] could not freeze the game: ${err.message}`); current.frozenPids = []; }
    wiimoteReader.hold(false);          // the pause menu is steered with them
    pauseHook(true);
}

function thaw() {
    if (!current) return;
    if (current.frozenPids && current.frozenPids.length) procs.freeze(current.frozenPids, false);
    current.frozenPids = [];
}

function resumeGame() {
    if (!current || !current.paused) return;
    thaw();
    current.paused = false;
    if (current.emulator === 'dolphin') wiimoteReader.hold(true);
    console.log('[PAUSE] resume');
    pauseHook(false);
}

function togglePause() { return current && current.paused ? resumeGame() : pauseGame(); }

// Windows has no joystick devices for lib/hotkey.js to read: a hidden window of the app (ui/padwatch.html) watches the
// controllers instead and says when Back + Start goes down and up. Held for the pause hold time, it pauses or resumes,
// exactly like the Linux hotkey; it must be let go before it can do so again.
const combo = { timer: null, fired: false };
function padCombo(held) {
    if (!held) {
        clearTimeout(combo.timer);
        combo.timer = null;
        combo.fired = false;
        return;
    }
    if (!current || !current.path || combo.timer || combo.fired) return;
    combo.timer = setTimeout(() => { combo.timer = null; combo.fired = true; togglePause(); }, config.getPauseHold() * 1000);
}

// Stops the game and starts it again on the same save (the way new controller settings take effect)
function restartCurrent() {
    if (!current || !current.path) return false;
    restartTarget = { path: current.path, slotId: current.slotId };
    restarting = true;
    stopCurrent();
    return true;
}

// Quits the running game
function stopCurrent() {
    if (!current || !current.child) return;
    current.stopping = true;
    const { emu, child } = current;
    console.log(`[HOTKEY] Stopping ${emu.id}`);
    // Ask it to end first, then let a frozen game run: it hears the request the moment it wakes and does not play on
    child.kill('SIGTERM');
    if (current.frozenPids && current.frozenPids.length) procs.signal(current.frozenPids, 'SIGTERM');
    thaw();
    setTimeout(() => { if (current && current.child === child) runner.forceKill(emu, child); }, 3000);
}

// Opens the emulator's own window (no game) so the user can set up controllers, BIOS, etc.
async function openEmulator(id, onGameState, extraArgs = [], grantDir = null) {
    const emu = emulatorsById.get(id);
    if (!emu) return { status: 404, body: { error: 'unknown', message: 'Unknown emulator' } };
    if (current || launching) return { status: 409, body: { error: 'busy', message: 'An emulator is already running' } };
    if (!await runner.isInstalled(emu)) {
        return { status: 409, body: { error: 'not_installed', emulator: emu.id, message: `${emu.name} ${runner.manual ? 'was not found. Locate it first' : 'is not installed'}` } };
    }

    await runner.grantAccess(emu, config.getRomsDir());
    if (grantDir) await runner.grantAccess(emu, grantDir);
    console.log(`[OPEN] ${emu.name}`);
    current = { emulator: emu.id, path: null, emu };
    lastError = null;
    const started = Date.now();
    current.child = runner.launch(emu, [...(emu.guiArgs || []), ...extraArgs], (code, stderr) => {
        current = null;
        if (code !== 0 && Date.now() - started < 10000) {
            lastError = `${emu.name} exited with an error: ${(stderr || '').trim().split('\n').pop()}`;
        }
        if (onGameState) onGameState(false);
    }, virtualLaunchEnvironment());
    if (onGameState) onGameState(true);
    return { status: 200, body: { status: 'opened', emulator: emu.id } };
}

// ---------- HTTP ----------

function sendJson(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
}

function readJson(req) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', chunk => {
            data += chunk;
            if (data.length > 65536) { reject(new Error('Body too large')); req.destroy(); }
        });
        req.on('end', () => {
            try { resolve(data ? JSON.parse(data) : {}); } catch (err) { reject(err); }
        });
    });
}

// A paired controller only counts as connected once the system shows it as a controller (a HID device with its address:
// the controller part connected, not only Bluetooth's radio link). Wii Remotes included, whose input devices carry no address.
const inputPresent = address => controllers.hidPresent(address);
const bluetooth = bluetoothLib.createBluetooth({ log: console.log, inputPresent: runner.platform === 'linux' ? inputPresent : null });
const wiimoteAccess = wiimoteAccessLib.createWiimoteAccess({ platform: runner.platform });

// /api/bluetooth/*. Returns true when it sent a response.
async function handleBluetooth(route, req, res) {
    try {
        if (route === 'GET /api/bluetooth') {
            const [status, paired] = await Promise.all([bluetooth.status(), bluetooth.paired()]);
            return sendJson(res, 200, { ...status, paired, wiiRemotes: config.getWiiRemotes(), wiimoteAccess: wiimoteAccess.status() }), true;
        }
        if (route === 'POST /api/bluetooth/wiimote-access') {
            // One password prompt: Dolphin may use Wii Remotes the computer holds (see lib/wiimoteaccess.js)
            const status = await wiimoteAccess.install({ onLine: line => console.log(`[WIIMOTE] ${line}`) });
            return sendJson(res, 200, { wiimoteAccess: status }), true;
        }
        if (route === 'GET /api/bluetooth/job') return sendJson(res, 200, { job: bluetooth.snapshot() }), true;
        if (route === 'POST /api/bluetooth/setup') return sendJson(res, 200, { job: await bluetooth.setup() }), true;
        if (route === 'POST /api/bluetooth/pair') return sendJson(res, 200, { job: bluetooth.startPairing((await readJson(req)).kind) }), true;
        if (route === 'POST /api/bluetooth/cancel') return sendJson(res, 200, { job: bluetooth.cancel() }), true;
        if (route === 'POST /api/bluetooth/forget') return sendJson(res, 200, await bluetooth.forget((await readJson(req)).address)), true;
        if (route === 'POST /api/bluetooth/disconnect') return sendJson(res, 200, await bluetooth.disconnect((await readJson(req)).address)), true;
        if (route === 'POST /api/bluetooth/open-settings') return sendJson(res, 200, { ok: bluetooth.openSystemSettings() }), true;
        if (route === 'POST /api/bluetooth/wiiremotes') {
            const n = (await readJson(req)).count;
            if (!Number.isInteger(n) || n < 0 || n > 4) return sendJson(res, 400, { error: 'bad_count', message: 'Choose between 0 and 4 Wii Remotes' }), true;
            config.setWiiRemotes(n);
            // Dolphin's sandbox needs Bluetooth access before it can find real remotes
            if (n > 0) await runner.allowBluetooth(emulatorsById.get('dolphin')).catch(() => {});
            setupControllers(['dolphin']);
            return sendJson(res, 200, { wiiRemotes: n }), true;
        }
    } catch (err) {
        const known = ['MANUAL', 'BUSY', 'BAD_KIND', 'BAD_ADDRESS'].includes(err.code);
        console.error(`[BT] ${route}: ${err.message}`);
        return sendJson(res, known ? 409 : 500, { error: err.code || 'failed', message: err.message }), true;
    }
    return false;
}

// The computer: restart, shut down, kiosk mode (Ubuntu), leave the menu
const setupLib = require('./lib/setup');
const setupFlow = setupLib.createSetup({
    platform: process.platform, env: process.env, getRomsDir: () => config.getRomsDir(),
    isDone: () => config.getSetupDone(), setDone: v => config.setSetupDone(v),
    daemonRunning: () => !!daemonBridge.daemonConnected,
    emulators: () => emulatorStates(),
    probeFfmpeg: async () => { const f = await ffmpegTool.find(); return { found: !!f, version: f && f.version }; },
    ffmpegHint: manifest.tools.ffmpeg.linux.hint,
    probeNetd: async () => ({ found: require('./lib/netd/supervisor').binaryCandidates({ projectRoot: path.resolve(__dirname, '..'), resourcesPath: process.resourcesPath }).candidates.some(c => { try { return fs.statSync(c).isFile(); } catch { return false; } }) }),
    probeVigem: () => new Promise(resolve => { if (process.platform !== 'win32') return resolve(true); require('child_process').execFile('sc', ['query', 'ViGEmBus'], { timeout: 5000 }, err => resolve(!err)); }),
});
const system = systemLib.createSystem({ platform: runner.platform, configDir: path.dirname(config.configFile) });
let systemJob = null;
const updater = updaterLib.createUpdater();
const audio = audioLib.createAudio({ platform: runner.platform });
const tv = cecLib.createCec({ platform: runner.platform });
const wifi = wifiLib.createWifi({ platform: runner.platform });
let wifiJob = null;

// While a game runs or launches, nothing is downloaded or installed
const updateBusy = () => isGameRunning() || !!(packagedUpdater && packagedUpdater.busy());

// GET /api/system/update (and the check): the updater's own answer, plus the build and what the app can do afterwards
async function updateView(check) {
    const extra = { build: buildInfo.readBuildInfo(), canRestart: !!restartHook || !!packagedUpdater };
    if (packagedUpdater) return { ...(check ? await packagedUpdater.check() : packagedUpdater.status()), ...extra };
    return { ...(check ? await updater.check() : await updater.status()), kind: packagedUpdaterLib.detectKind({ isPackaged: false }), ...extra };
}

function systemView() {
    return { platform: runner.platform, kiosk: system.status(), job: systemJob && { kind: systemJob.kind, phase: systemJob.phase, message: systemJob.message, lines: systemJob.lines.slice(-4) } };
}

async function handleSystem(route, req, res) {
    try {
        if (route === 'GET /api/system') return sendJson(res, 200, systemView()), true;
        if (route === 'GET /api/system/wifi') return sendJson(res, 200, { ...(await wifi.diagnose()), job: wifiJob && { kind: wifiJob.kind, phase: wifiJob.phase, message: wifiJob.message, lines: wifiJob.lines.slice(-8) } }), true;
        if (route === 'POST /api/system/wifi/repair' || route === 'POST /api/system/wifi/sleepfix') {
            if (!wifi.supported) return sendJson(res, 409, { error: 'unsupported', message: 'This is for Linux' }), true;
            if (wifiJob && wifiJob.phase === 'running') return sendJson(res, 409, { error: 'busy', message: 'Something is already in progress' }), true;
            const repair = route.endsWith('/repair');
            let on = true;
            if (!repair) { on = (await readJson(req)).enabled; if (typeof on !== 'boolean') return sendJson(res, 400, { error: 'bad_request', message: 'Say whether to turn it on' }), true; }
            const job = wifiJob = { kind: repair ? 'repair' : on ? 'sleepfix-on' : 'sleepfix-off', phase: 'running', message: '', lines: [] };
            const onLine = line => { job.message = line; job.lines.push(line); console.log(`[WIFI] ${line}`); };
            (repair ? wifi.repair({ onLine }) : wifi.setSleepFix(on, { onLine }))
                .then(() => { job.phase = 'done'; if (repair) job.message = 'Wi-Fi is back'; })
                .catch(err => { job.phase = 'failed'; job.message = err.message; console.error(`[WIFI] ${err.message}`); });
            return sendJson(res, 200, { ok: true }), true;
        }
        if (route === 'POST /api/system/power') {
            const { action, admin: asAdmin } = await readJson(req);
            if (!['restart', 'shutdown', 'sleep'].includes(action)) return sendJson(res, 400, { error: 'bad_action', message: 'Choose restart, sleep or shut down' }), true;
            console.log(`[SYSTEM] ${action}${asAdmin ? ' (as administrator)' : ''}`);
            const r = await system.power(action, { asAdmin: !!asAdmin });
            if (!r.ok) console.error(`[SYSTEM] ${action}: ${r.message}`);
            return sendJson(res, r.ok ? 200 : 409, r.ok ? { ok: true } : { error: r.admin ? 'needs_admin' : 'failed', message: r.message }), true;
        }
        if (route === 'GET /api/system/next-start') return sendJson(res, 200, { checks: await system.nextStart(), login: await system.loginDiagnosis() }), true;
        if (route === 'POST /api/system/kiosk/repair') {
            const { xorg } = await readJson(req);
            const login = await system.repairLogin({ xorg: !!xorg, onLine: line => console.log(`[SYSTEM] ${line}`) });
            return sendJson(res, 200, { checks: await system.nextStart(), login }), true;
        }
        if (route === 'POST /api/system/kiosk/wifi') {
            const { name, psk } = await readJson(req);
            await system.fixWifi(name, psk, { onLine: line => console.log(`[SYSTEM] ${line}`) });
            return sendJson(res, 200, { checks: await system.nextStart() }), true;
        }
        if (route === 'GET /api/system/sound') return sendJson(res, 200, { audio: await audio.status(), tv: await tv.status() }), true;
        if (route === 'POST /api/system/sound') {
            const body = await readJson(req);
            if (body.output !== undefined) await audio.setOutput(String(body.output));
            if (body.mute !== undefined) await audio.setMute(!!body.mute);
            if (body.volume !== undefined) await audio.setVolume(body.volume);
            return sendJson(res, 200, { audio: await audio.status(), tv: await tv.status() }), true;
        }
        if (route === 'POST /api/system/tv') {
            await tv.press((await readJson(req)).key);
            return sendJson(res, 200, { ok: true }), true;
        }
        if (route === 'POST /api/system/tv/install') {
            await tv.install({ onLine: line => console.log(`[TV] ${line}`) });
            return sendJson(res, 200, { audio: await audio.status(), tv: await tv.status() }), true;
        }
        // Software update. A git checkout pulls (lib/updater.js); an installed copy uses GitHub Releases (lib/packagedupdater.js).
        // GET answers the shape written in plans/console-platform/S13-release-install-update.md ("As built", step 5).
        if (route === 'GET /api/system/update') return sendJson(res, 200, await updateView(false)), true;
        if (route === 'GET /api/system/update/log') return sendJson(res, 200, { text: packagedUpdater ? packagedUpdater.debugLog() : 'This copy updates with git: there is no update log.' }), true;
        if (route === 'POST /api/system/update/check') return sendJson(res, 200, await updateView(true)), true;
        if (route === 'POST /api/system/update/download') {
            // Installed copies download by themselves when no game runs; this starts it now (Settings), same refusals as Update
            if (!packagedUpdater) return sendJson(res, 409, { error: 'unsupported', message: 'This copy updates with git: press Update' }), true;
            if (updateBusy()) return sendJson(res, 409, { error: 'busy', message: 'Quit the game first' }), true;
            if (systemJob && systemJob.phase === 'running') return sendJson(res, 409, { error: 'busy', message: 'Something is already in progress' }), true;
            const st = packagedUpdater.status();
            if (!st.supported || packagedUpdater.kind() === 'portable') return sendJson(res, 409, { error: 'unsupported', message: st.reason || 'The portable program does not update itself: download the new version from the Release page.', releaseUrl: st.releaseUrl }), true;
            if (!st.available) return sendJson(res, 409, { error: 'nothing', message: 'There is no new version to download' }), true;
            packagedUpdater.download().catch(err => { if (err.code !== 'PAUSED') console.error(`[UPDATE] download: ${err.message}`); });
            return sendJson(res, 200, await updateView(false)), true;
        }
        if (route === 'POST /api/system/update') {
            // Pulls (git) or installs (installed copy) the new version, then the app starts again on it (kiosk mode included)
            if (updateBusy()) return sendJson(res, 409, { error: 'busy', message: 'Quit the game first' }), true;
            if (systemJob && systemJob.phase === 'running') return sendJson(res, 409, { error: 'busy', message: 'Something is already in progress' }), true;
            if (packagedUpdater) {
                const st = packagedUpdater.status();
                if (!st.supported || packagedUpdater.kind() === 'portable') return sendJson(res, 409, { error: 'unsupported', message: st.reason || 'The portable program does not update itself: download the new version from the Release page.', releaseUrl: st.releaseUrl }), true;
                if (!st.available) return sendJson(res, 409, { error: 'nothing', message: 'Already up to date' }), true;
                const job = systemJob = { kind: 'update', phase: 'running', message: st.downloaded ? 'Installing…' : 'Downloading the update…', lines: [] };
                const onLine = line => { job.message = line; job.lines.push(line); console.log(`[UPDATE] ${line}`); };
                (async () => {
                    if (!packagedUpdater.status().downloaded) { onLine(`Downloading version ${st.latest}…`); await packagedUpdater.download(); }
                    onLine(`Installing version ${st.latest}. Starting again…`);
                    await packagedUpdater.install();       // the app quits here (electron/main.js stops the daemon first)
                    job.phase = 'done';
                })().catch(err => { job.phase = 'failed'; job.message = err.message; console.error(`[UPDATE] ${err.message}`); });
                return sendJson(res, 200, systemView()), true;
            }
            const job = systemJob = { kind: 'update', phase: 'running', message: 'Checking GitHub…', lines: [] };
            const onLine = line => { job.message = line; job.lines.push(line); console.log(`[UPDATE] ${line}`); };
            updater.update({ onLine }).then(r => {
                job.phase = 'done';
                if (!r.updated) { job.message = r.message; return; }
                console.log(`[UPDATE] ${r.from} -> ${r.to}${r.installed ? ' (npm install ran)' : ''}`);
                if (restartHook) { job.message = 'Updated. Starting again…'; setTimeout(() => restartHook(), 1500); }
                else job.message = 'Updated. Restart the menu to use it.';
            }).catch(err => { job.phase = 'failed'; job.message = err.message; console.error(`[UPDATE] ${err.message}`); });
            return sendJson(res, 200, systemView()), true;
        }
        if (route === 'POST /api/system/quit') {
            system.markClosed();        // kiosk mode: closed on purpose, so it is not started again
            sendJson(res, 200, { ok: true });
            setTimeout(() => process.exit(0), 300);
            return true;
        }
        if (route === 'POST /api/system/kiosk') {
            const { enabled } = await readJson(req);
            if (typeof enabled !== 'boolean') return sendJson(res, 400, { error: 'bad_request', message: 'Say whether kiosk mode is on' }), true;
            if (!system.status().supported) return sendJson(res, 409, { error: 'unsupported', message: 'Kiosk mode is set up for Ubuntu (Linux) only' }), true;
            if (systemJob && systemJob.phase === 'running') return sendJson(res, 409, { error: 'busy', message: 'Something is already in progress' }), true;
            const job = systemJob = { kind: enabled ? 'kiosk-on' : 'kiosk-off', phase: 'running', message: '', lines: [] };
            const onLine = line => { job.message = line; job.lines.push(line); console.log(`[SYSTEM] ${line}`); };
            (enabled ? system.enable({ onLine }) : system.disable({ onLine }))
                .then(() => { job.phase = 'done'; })
                .catch(err => { job.phase = 'failed'; job.message = err.message; console.error(`[SYSTEM] ${err.message}`); });
            return sendJson(res, 200, systemView()), true;
        }
    } catch (err) {
        console.error(`[SYSTEM] ${route}: ${err.message}`);
        return sendJson(res, 500, { error: 'failed', message: err.message }), true;
    }
    return false;
}

// The Joy-Con helper (joycond, Linux): what its setup screen shows, and the steps it runs (one at a time, polled while running)
async function helperView() {
    const st = await helper.status();
    bj.running = !!st.running;
    return { ...st, name: helper.name, enabled: config.getJoyconHelper().enabled, job: bj.job && { kind: bj.job.kind, phase: bj.job.phase, message: bj.job.message, lines: bj.job.lines.slice(-4) } };
}

function runHelperStep(kind, work) {
    if (bj.job && bj.job.phase === 'running') return false;
    const job = bj.job = { kind, phase: 'running', message: '', lines: [] };
    const onLine = line => { job.message = line; job.lines.push(line); };
    work(onLine).then(() => { job.phase = 'done'; if (!job.message) job.message = 'Done'; })
        .catch(err => { job.phase = 'failed'; job.message = err.message; console.error(`[JOYCOND] ${kind}: ${err.message}`); });
    return true;
}

async function handleHelper(route, req, res) {
    try {
        if (route === 'GET /api/joycon-helper') return sendJson(res, 200, await helperView()), true;
        if (!route.startsWith('POST ')) return false;
        if (!helper.supported) return sendJson(res, 409, { error: 'unsupported', message: 'This system needs no Joy-Con helper' }), true;
        const step = route.slice('POST /api/joycon-helper/'.length);
        if (step === 'install') runHelperStep('install', onLine => helper.install({ onLine }));
        else if (step === 'enable') {
            if (!helper.installed()) return sendJson(res, 409, { error: 'not_installed', message: `Install ${helper.name} first` }), true;
            if (!helper.driverInstalled()) return sendJson(res, 409, { error: 'no_driver', message: 'This kernel cannot use Switch controllers' }), true;
            config.setJoyconHelper({ enabled: true });
            runHelperStep('enable', async onLine => { onLine(`Starting ${helper.name}…`); await helper.start({ onLine }); await refreshHelper(); onLine(bj.running ? `${helper.name} is running` : `${helper.name} was started, give it a few seconds`); await syncNow(); });
        } else if (step === 'disable') {
            config.setJoyconHelper({ enabled: false });
            await helper.stop(); bj.running = false;
            await syncNow();
        } else if (step === 'uninstall') {
            config.setJoyconHelper({ enabled: false });
            await helper.uninstall(); bj.running = false;
            await syncNow();
        } else return false;
        return sendJson(res, 200, await helperView()), true;
    } catch (err) {
        console.error(`[JOYCOND] ${route}: ${err.message}`);
        return sendJson(res, 500, { error: 'failed', message: err.message }), true;
    }
}

// What the computer knows about each Wii Remote as a game starts, for the terminal: is it connected, is its controller part
// up (only then can the menu or Dolphin use it), may Dolphin open it, and which players Dolphin was told are real Wii Remotes
async function wiimoteReport() {
    try {
        const remotes = (await bluetooth.paired()).filter(d => d.type === 'wiimote');
        const access = wiimoteAccess.status();
        const view = inputconfig.describe(detectPads(), { players: config.getPlayers(), wiiRemotes: config.getWiiRemotes() }, mappings);
        const real = view.slots.filter(sl => sl.mode === 'real').map(sl => sl.index + 1);
        const yn = v => (v ? 'yes' : 'NO');
        console.log(`[WIIMOTE] players Dolphin uses a real Wii Remote for: ${real.length ? real.join(', ') : 'none'}`);
        if (!remotes.length) console.log('[WIIMOTE] no Wii Remote is paired with this computer');
        for (const r of remotes) console.log(`[WIIMOTE] ${r.name} ${r.address}: Bluetooth connected ${yn(r.connected)}, controller part up ${yn(controllers.hidPresent(r.address))}`);
        console.log(`[WIIMOTE] Dolphin may open connected Wii Remotes: ${access.remotes ? `${access.remotes - access.blocked} of ${access.remotes}` : 'none connected'}; permission rule installed ${yn(access.installed)}`);
    } catch (err) { console.log(`[WIIMOTE] could not check: ${err.message}`); }
}

// The Joy-Cons that make up a controller the computer joined (joycond's): the ones Bluetooth has connected whose address no
// controller on the list carries as its own
async function joyconsBehind(list) {
    const listed = new Set(list.flatMap(c => [c.address, ...(c.addresses || [])]).filter(Boolean));
    try {
        return (await bluetooth.paired()).filter(d => d.connected && (d.type === 'joycon-l' || d.type === 'joycon-r') && !listed.has(d.address)).map(d => d.address);
    } catch { return []; }
}

// Which player "Use it for the next player" gave each Wii Remote (by its Bluetooth address) while the menu runs
const realFor = new Map();

// What the Players screen shows
function playersView() {
    const list = detectPads();
    const settings = { players: config.getPlayers(), wiiRemotes: config.getWiiRemotes() };
    const view = describePadsView(list);
    return {
        platform: runner.platform,
        players: settings.players,
        wiiRemotes: settings.wiiRemotes,
        controllers: list.filter(c => !c.adapter && (c.pad || c.kind === 'wiimote')).map(c => ({ key: playersLib.padKey(c), name: c.name, label: c.label, connection: c.connection, kind: c.kind, family: mappingsLib.familyOf(c) })),
        slots: view.slots.map(s => ({ index: s.index, mode: s.mode, controller: s.controller ? s.controller.name : null, missing: s.missing, family: s.family, wii: s.wii.name, gc: s.gc.name, sw: s.sw.name, auto: s.auto })),
        adapter: list.some(c => c.adapter),
        profiles: mappings.list().map(p => ({ id: p.id, name: p.name, target: p.target, family: p.family, builtin: p.builtin, description: p.description })),
        synced: lastSetup.find(r => r.emulator === 'dolphin') || null
    };
}

// The Controllers page: every controller in player order (player 1 first, then the ones nobody is using), with the
// mapping each one has for each console
function controllersView() {
    const list = detectPads();
    const view = describePadsView(list);
    const slotOf = id => (view.playerOf[id] ? view.playerOf[id] - 1 : null);
    // what the player picked for each console ('auto' or a mapping id) and what automatic means for this controller
    const choicesOf = s => (s ? { choice: { wii: s.request.wii, gc: s.request.gc, sw: s.request.sw }, auto: s.auto } : { choice: null, auto: null });
    const mapOf = s => ({ wii: { id: s.wii.id, name: s.wii.name }, gc: { id: s.gc.id, name: s.gc.name }, sw: { id: s.sw.id, name: s.sw.name } });
    const charge = (runner.platform === 'win32' || daemonBridge.daemonConnected) ? new Map() : controllers.batteries();
    const shown = list.map(c => {
        const slot = slotOf(c.id);
        const s = slot === null ? null : view.slots[slot];
        const family = mappingsLib.familyOf(c);
        return {
            ...c, key: playersLib.padKey(c), roles: view.roles[c.id], family,
            slot, player: slot === null ? null : slot + 1, maps: s ? mapOf(s) : null, ...choicesOf(s),
            canCombine: c.pad && !c.adapter && c.kind === 'switch',
            battery: c.battery || controllers.batteryOf(c, charge)
        };
    });
    // Real Wii Remotes a player is set to use but that are not connected yet: Dolphin connects them itself
    const waiting = view.waiting.map(w => {
        const s = view.slots[w.player - 1];
        return { id: w.id, name: 'Wii Remote', kind: 'wiimote', label: 'Wii Remote', family: 'wiimote', connection: 'Bluetooth', virtual: true, pad: false, slot: w.player - 1, player: w.player, roles: w.roles, maps: mapOf(s), ...choicesOf(s), key: 'real' };
    });
    const ordered = [...shown, ...waiting].sort((a, b) => (a.slot ?? 99) - (b.slot ?? 99));
    // Which buttons each kind of controller has (by vendor:product), so the menu window can tell what the browser's button numbers mean
    const keyMap = {};
    if (!daemonBridge.daemonConnected) {
        for (const c of controllers.detect({ platform: runner.platform })) if (c.keys && c.keys.length) keyMap[`${c.vendor}:${c.product}`] = c.keys;
    }
    return {
        platform: runner.platform,
        daemonConnected: daemonBridge.daemonConnected,
        daemon: daemonBridge.getStatus(),
        controllers: ordered,
        keyMap,
        slots: view.slots.map(s => ({ index: s.index, mode: s.mode, controller: s.controller ? s.controller.name : (s.mode === 'real' ? 'Wii Remote' : null) })),
        profiles: mappings.list().map(p => ({ id: p.id, name: p.name, target: p.target, family: p.family, builtin: p.builtin })),
        autoSetup: config.getAutoControllers(),
        setup: lastSetup,
        // Dolphin may not open a Wii Remote the computer holds until it is allowed once (lib/wiimoteaccess.js)
        wiimoteAccess: runner.platform === 'linux' ? wiimoteAccess.status() : null
    };
}

// Writes the saved players and mappings into every installed emulator now
async function syncNow() {
    const states = await emulatorStates();
    const ids = states.emulators.filter(e => e.installed).map(e => e.id);
    return setupControllers(ids);
}

// /api/daemon/*. Returns true when it sent a response.
async function handleDaemon(route, req, res) {
    try {
        if (route === 'GET /api/daemon/status') {
            return sendJson(res, 200, daemonBridge.getStatus()), true;
        }
        if (!route.startsWith('POST ')) {
            return false;
        }
        const body = await readJson(req);
        if (route === 'POST /api/daemon/assign') {
            await daemonBridge.assign(body.controllerId, Number(body.slotIndex));
            await syncNow();
            return sendJson(res, 200, daemonBridge.getStatus()), true;
        }
        if (route === 'POST /api/daemon/unassign') {
            await daemonBridge.unassign(body.controllerId);
            await syncNow();
            return sendJson(res, 200, daemonBridge.getStatus()), true;
        }
        if (route === 'POST /api/daemon/swap') {
            await daemonBridge.swapSlots(Number(body.slotA), Number(body.slotB));
            await syncNow();
            return sendJson(res, 200, daemonBridge.getStatus()), true;
        }
        if (route === 'POST /api/daemon/joycon-mode') {
            await daemonBridge.setJoyConMode(body.controllerId, body.mode);
            await syncNow();
            return sendJson(res, 200, daemonBridge.getStatus()), true;
        }
        if (route === 'POST /api/daemon/auto-assign') {
            await daemonBridge.autoAssign();
            await syncNow();
            return sendJson(res, 200, daemonBridge.getStatus()), true;
        }
    }
    catch (err) {
        const isValidation = err instanceof TypeError || err instanceof RangeError;
        const status = isValidation ? 400 : (err.message && err.message.includes('not connected') ? 503 : 500);
        return sendJson(res, status, { error: isValidation ? 'invalid' : 'daemon_error', message: err.message }), true;
    }
    return false;
}

// /api/players and /api/mappings. Returns true when it sent a response.
async function handlePlayers(route, req, res) {
    try {
        if (route === 'GET /api/players') return sendJson(res, 200, playersView()), true;
        if (route === 'POST /api/players') {
            const body = await readJson(req);
            if (!Array.isArray(body.players)) return sendJson(res, 400, { error: 'bad_players', message: 'Send the four players' }), true;
            config.setPlayers(body.players);
            await syncNow();
            return sendJson(res, 200, playersView()), true;
        }
        if (route === 'POST /api/players/sync') {
            await syncNow();
            return sendJson(res, 200, playersView()), true;
        }
        if (route === 'POST /api/players/move') {
            // A controller (or a player's Wii Remote) moves to another player; whoever was there takes its old place
            const body = await readJson(req);
            const to = Number(body.to);
            const detected = detectPads();
            const { slots } = describePadsView(detected);
            if (!Number.isInteger(to) || to < 0 || to >= playersLib.PLAYERS) return sendJson(res, 400, { error: 'bad_player', message: 'Choose player 1 to 4' }), true;
            if (body.from !== undefined && body.from !== null) {
                const from = Number(body.from);
                if (!Number.isInteger(from) || from < 0 || from >= playersLib.PLAYERS) return sendJson(res, 400, { error: 'bad_player', message: 'Choose player 1 to 4' }), true;
                config.setPlayers(playersLib.swap(config.getPlayers(), slots, from, to));
                if (daemonBridge.daemonConnected) {
                    await daemonBridge.swapSlots(from, to);
                    await daemonBridge.client.queryState().catch(() => {});
                }
            }
            else if (typeof body.key === 'string' && body.key.startsWith('pad:')) {
                config.setPlayers(playersLib.place(config.getPlayers(), slots, body.key, to));
                if (daemonBridge.daemonConnected) {
                    const target = detected.find(c => playersLib.padKey(c) === body.key || c.id === body.key);
                    if (target && target.daemonId) {
                        await daemonBridge.assign(target.daemonId, to);
                        await daemonBridge.client.queryState().catch(() => {});
                    }
                }
            }
            else if (typeof body.id === 'string' && daemonBridge.daemonConnected) {
                const target = detected.find(c => c.id === body.id || c.daemonId === body.id);
                if (!target || !target.daemonId) {
                    return sendJson(res, 404, { error: 'not_found', message: 'Controller not found' }), true;
                }
                await daemonBridge.assign(target.daemonId, to);
                await daemonBridge.client.queryState().catch(() => {});
            }
            else {
                return sendJson(res, 400, { error: 'bad_move', message: 'Say which controller to move' }), true;
            }
            await syncNow();
            return sendJson(res, 200, controllersView()), true;
        }
        if (route === 'POST /api/players/mapping') {
            // One player's mapping for one console, chosen from the Controllers page
            const body = await readJson(req);
            const field = { wii: 'wii', gamecube: 'gc', switch: 'sw' }[body.target];
            const player = Number(body.player);
            if (!field || !Number.isInteger(player) || player < 0 || player >= playersLib.PLAYERS) return sendJson(res, 400, { error: 'bad_mapping', message: 'Choose a player and a console' }), true;
            if (body.id !== 'auto') {
                const profile = mappings.get(body.id);
                if (!profile || profile.target !== body.target) return sendJson(res, 400, { error: 'bad_mapping', message: 'That mapping is not for this console' }), true;
            }
            const list = config.getPlayers();
            list[player] = { ...list[player], [field]: body.id };
            config.setPlayers(list);
            await syncNow();
            return sendJson(res, 200, controllersView()), true;
        }
        if (route === 'POST /api/controllers/combine' || route === 'POST /api/controllers/split') {
            // Two Switch controllers as one gamepad (or back to two)
            const body = await readJson(req);
            const now = config.getJoyconPairs();
            const same = (p, a, b) => (p[0] === a && p[1] === b) || (p[0] === b && p[1] === a);
            const before = detectPads();
            if (route.endsWith('/combine')) {
                if (typeof body.a !== 'string' || typeof body.b !== 'string' || body.a === body.b) return sendJson(res, 400, { error: 'bad_pair', message: 'Choose two different controllers' }), true;
                const touches = p => p.includes(body.a) || p.includes(body.b);
                config.setJoyconPairs({ merges: [...now.merges.filter(p => !touches(p)), [body.a, body.b]], splits: now.splits.filter(p => !same(p, body.a, body.b)) });
                if (daemonBridge.daemonConnected) {
                    const matchPad = ref => before.find(c => playersLib.padKey(c) === ref || c.id === ref || c.daemonId === ref);
                    const padA = matchPad(body.a);
                    const padB = matchPad(body.b);
                    const daemonTarget = [padA, padB].find(p => p && p.daemonId);
                    if (daemonTarget) {
                        await daemonBridge.setJoyConMode(daemonTarget.daemonId, 'combined').catch(() => {});
                        await daemonBridge.client.queryState().catch(() => {});
                    }
                }
                else {
                    // the player that had either of them keeps the pair
                    const pair = detectPads().find(c => c.combined && c.memberKeys.includes(body.a) && c.memberKeys.includes(body.b));
                    if (pair) config.setPlayers(playersLib.repin(config.getPlayers(), [body.a, body.b], playersLib.padKey(pair)));
                }
            }
            else {
                const members = Array.isArray(body.members) ? body.members : [];
                if (daemonBridge.daemonConnected) {
                    const pair = before.find(c => (
                        c.combined
                        && (
                            (members.length === 2 && members.every(m => c.memberKeys.includes(m) || (c.members && c.members.includes(m))))
                            || (typeof body.key === 'string' && (playersLib.padKey(c) === body.key || c.id === body.key))
                        )
                    ));
                    if (!pair || !pair.daemonId) {
                        return sendJson(res, 400, { error: 'bad_pair', message: 'Say which controller to split' }), true;
                    }
                    await daemonBridge.setJoyConMode(pair.daemonId, 'split_left').catch(() => {});
                    await daemonBridge.client.queryState().catch(() => {});
                }
                else {
                    if (members.length !== 2 || members.some(m => typeof m !== 'string')) return sendJson(res, 400, { error: 'bad_pair', message: 'Say which controller to split' }), true;
                    const [a, b] = members;
                    // A pair made by hand is forgotten; one the menu made by itself is remembered as taken apart
                    const made = now.merges.some(p => same(p, a, b));
                    config.setJoyconPairs({ merges: now.merges.filter(p => !same(p, a, b)), splits: made ? now.splits : [...now.splits.filter(p => !same(p, a, b)), [a, b]] });
                    // the player that had the pair keeps its first half
                    const pair = before.find(c => c.combined && c.memberKeys.includes(a) && c.memberKeys.includes(b));
                    if (pair) config.setPlayers(playersLib.repin(config.getPlayers(), [playersLib.padKey(pair)], a));
                }
            }
            await syncNow();
            return sendJson(res, 200, controllersView()), true;
        }
        if (route === 'POST /api/players/add-real') {
            // "Use this Wii Remote": the first player who has no controller right now gets it (the others keep theirs). The same
            // remote asked for again keeps the player it already has, so pairing it twice does not keep two players for it.
            const body = await readJson(req);
            const address = typeof body.address === 'string' ? body.address.toUpperCase() : null;
            const { slots } = inputconfig.describe(detectPads(), { players: config.getPlayers(), wiiRemotes: config.getWiiRemotes() }, mappings);
            const had = address ? realFor.get(address) : undefined;
            if (had !== undefined && slots[had] && slots[had].mode === 'real') return sendJson(res, 200, { player: had + 1 }), true;
            const done = playersLib.addReal(config.getPlayers(), slots);
            if (!done) return sendJson(res, 409, { error: 'full', message: 'All four players already have a controller. Change one on the Controllers page.' }), true;
            config.setPlayers(done.players);
            if (address) realFor.set(address, done.player);
            await syncNow();
            return sendJson(res, 200, { player: done.player + 1 }), true;
        }
        if (route === 'POST /api/players/fill') {
            // The Connect screen closed. Like the Switch: the controllers that no player asked for by name take the lowest free
            // players in the order they connected (a free player has nothing, or a controller only on automatic, or is kept
            // for one that is not here), and keep them from now on. A player kept for a real Wii Remote stays as it is.
            const list = detectPads();
            const players = config.getPlayers();
            const view = inputconfig.describe(list, { players, wiiRemotes: config.getWiiRemotes() }, mappings);
            const held = new Set(view.slots.filter(sl => sl.mode === 'pad' && sl.request.device !== 'auto').map(sl => sl.controller));
            const toPlace = list.filter(c => c.pad && !c.adapter && !held.has(c));
            const free = view.slots.filter(sl => sl.mode === 'empty' || (sl.mode === 'pad' && sl.request.device === 'auto')).map(sl => sl.index);
            const placed = [];
            toPlace.forEach((c, i) => {
                if (i >= free.length) return;
                const to = free[i];
                players[to] = { ...players[to], device: playersLib.padKey(c) };
                if (view.playerOf[c.id] !== to + 1) placed.push({ name: c.name, player: to + 1 });
            });
            config.setPlayers(players);
            await syncNow();
            return sendJson(res, 200, { ...controllersView(), placed }), true;
        }
        if (route === 'POST /api/controllers/remove') {
            // B on the Controllers page. A Bluetooth controller is disconnected (stays paired: a button press connects it again)
            // or forgotten (has to be paired again); either way its player is free for the next controller. A real Wii Remote
            // a player was only kept for is let go the same way.
            const body = await readJson(req);
            // Daemon-tracked controller with a slot: B unassigns it instead of touching the hardware (Windows has no USB/BT
            // control to touch anyway). It stays connected and listed, just with no player, until A puts it on a slot again.
            if (body.how === 'unassign' && daemonBridge.daemonConnected) {
                const list = detectPads();
                const c = list.find(x => playersLib.padKey(x) === body.key || x.id === body.key);
                if (!c) return sendJson(res, 404, { error: 'gone', message: 'That controller is not connected any more' }), true;
                if (c.daemonId) await daemonBridge.unassign(c.daemonId);
                await syncNow();
                return sendJson(res, 200, controllersView()), true;
            }
            const how = body.how === 'forget' ? 'forget' : 'disconnect';
            const list = detectPads();
            const settings = { players: config.getPlayers(), wiiRemotes: config.getWiiRemotes() };
            const view = inputconfig.describe(list, settings, mappings);
            let player = null, key = null, addresses = [];
            if (body.key === 'real') {
                player = Number(body.player) - 1;
                if (!Number.isInteger(player) || !view.slots[player] || view.slots[player].mode !== 'real') return sendJson(res, 400, { error: 'bad_player', message: 'That player has no Wii Remote' }), true;
            } else {
                const c = list.find(x => playersLib.padKey(x) === body.key);
                if (!c) return sendJson(res, 404, { error: 'gone', message: 'That controller is not connected any more' }), true;
                key = playersLib.padKey(c);
                addresses = c.addresses && c.addresses.length ? c.addresses : c.address ? [c.address] : [];
                // A Switch controller with no address of its own (two Joy-Cons joycond joined, made by the computer) is removed
                // through the Joy-Cons Bluetooth has connected that are not on the list as controllers of their own.
                // Windows has no such lookup (this app does not control Bluetooth there at all, see lib/bluetooth.js), so
                // there is nothing to try: go straight to telling the person what actually removes it.
                if (!addresses.length && c.kind === 'switch' && runner.platform !== 'win32') addresses = await joyconsBehind(list);
                if (!addresses.length) {
                    const message = runner.platform === 'win32'
                        ? `${c.name}: this app does not control Bluetooth or USB on Windows. Unplug it (if wired) or turn it off (if wireless) to remove it from this list.`
                        : c.kind === 'switch'
                            ? `${c.name}: Bluetooth has no Joy-Con connected for it. Turn the Joy-Cons off to remove it.`
                            : `${c.name} is plugged in. Unplug it to remove it.`;
                    return sendJson(res, 409, { error: 'wired', message }), true;
                }
                player = view.playerOf[c.id] ? view.playerOf[c.id] - 1 : null;
            }
            for (const address of addresses) {
                const r = await (how === 'forget' ? bluetooth.forget(address) : bluetooth.disconnect(address));
                if (!r.ok) return sendJson(res, 500, { error: 'failed', message: 'Bluetooth did not let go of it. Turn the controller off, or try Forget.' }), true;
                realFor.delete(address);
            }
            if (player !== null) {
                // The old "number of real Wii Remotes" setting keeps the first players for remotes: write those out first
                const wii = config.getWiiRemotes();
                let players = config.getPlayers();
                if (wii > 0) { players = players.map((p, i) => (i < wii && p.device === 'auto' ? { ...p, device: 'real' } : p)); config.setWiiRemotes(0); }
                config.setPlayers(playersLib.release(players, view.slots, player, key));
            } else if (key) config.setPlayers(playersLib.release(config.getPlayers(), view.slots, -1, key));
            for (const [a, n] of realFor) if (n === player) realFor.delete(a);
            await syncNow();
            return sendJson(res, 200, controllersView()), true;
        }
        if (route === 'GET /api/mappings') {
            // The inputs a mapping can use depend on the console and on the kind of controller it is for
            const sources = Object.fromEntries(Object.keys(mappingsLib.TARGETS).map(t => [t, Object.fromEntries(['generic', 'nintendo'].map(f => [f, mappingsLib.sourcesFor(f, t)]))]));
            return sendJson(res, 200, { profiles: mappings.list(), controls: mappingsLib.CONTROLS, settings: mappingsLib.SETTINGS, settingDefs: mappingsLib.SETTING_DEFS, sources, targets: mappingsLib.TARGETS, families: mappingsLib.FAMILIES, extensions: mappingsLib.EXTENSIONS, folder: config.mappingsDir }), true;
        }
        if (route === 'POST /api/mappings') {
            const saved = mappings.save(await readJson(req));
            await syncNow();
            return sendJson(res, 200, { profile: saved }), true;
        }
        if (route === 'POST /api/mappings/duplicate') {
            const body = await readJson(req);
            return sendJson(res, 200, { profile: mappings.duplicate(body.id, typeof body.name === 'string' ? body.name : undefined) }), true;
        }
        if (route === 'POST /api/mappings/delete') {
            mappings.remove((await readJson(req)).id);
            await syncNow();
            return sendJson(res, 200, { ok: true }), true;
        }
    } catch (err) {
        const known = err instanceof mappingsLib.MappingError;
        if (!known) console.error(`[PADS] ${route}: ${err.message}`);
        return sendJson(res, known ? 400 : 500, { error: err.code || 'failed', message: err.message }), true;
    }
    return false;
}

// Only this machine's own pages may use the API (blocks DNS rebinding and cross-site requests)
function allowed(req) {
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) return false;
    if (req.method !== 'GET' && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.origin || '')) return false;
    return true;
}

// What Settings shows about library sharing
function librarySettings(extra = {}) {
    const { sharing, remote: r } = config.getLibrary();
    return {
        sharing: { enabled: sharing.enabled, port: sharing.port, key: sharing.key, running: share.running(), addresses: library.localAddresses(sharing.port) },
        remote: { address: r.address, hasKey: !!r.key, error: remote.error, name: remote.index && remote.index.address === r.address ? remote.index.name : null,
                  games: remote.index && remote.index.address === r.address ? remote.index.games.length : null },
        ...extra
    };
}

// /api/library/*. Returns true when it sent a response.
async function handleLibrary(route, req, res) {
    try {
        if (route === 'GET /api/library/settings') return sendJson(res, 200, librarySettings()), true;
        if (route === 'POST /api/library/settings') {
            const body = await readJson(req);
            const next = { sharing: {}, remote: {} };
            if (body.sharing) {
                if (typeof body.sharing.enabled === 'boolean') next.sharing.enabled = body.sharing.enabled;
                if (Number.isInteger(body.sharing.port)) next.sharing.port = body.sharing.port;
                if (body.sharing.newKey || (body.sharing.enabled && !config.getLibrary().sharing.key)) next.sharing.key = library.newKey();
            }
            if (body.remote) {
                if (typeof body.remote.address === 'string') next.remote.address = body.remote.address;
                if (typeof body.remote.key === 'string' && body.remote.key) next.remote.key = body.remote.key;
            }
            config.setLibrary(next);
            const shareError = body.sharing ? await applyShareSettings() : null;
            if (body.remote) { remote = { index: null, at: 0, failedAt: 0, error: null }; await remoteIndex({ force: true, timeoutMs: 6000 }); }
            return sendJson(res, 200, librarySettings({ shareError })), true;
        }
        if (route === 'POST /api/library/test') {
            const body = await readJson(req);
            const saved = config.getLibrary().remote;
            const address = typeof body.address === 'string' && body.address ? body.address : saved.address;
            const key = typeof body.key === 'string' && body.key ? body.key : saved.key;
            // Testing a typed address never saves it: only Save commits it, so what the box shows stays whatever was last typed
            if (address === saved.address && key === saved.key) {
                const idx = await remoteIndex({ force: true, timeoutMs: 6000 });
                return sendJson(res, 200, idx ? { ok: true, name: idx.name, games: idx.games.length } : { ok: false, ...(remote.error || { message: 'Enter the server address and key first' }) }), true;
            }
            if (!address || !key) return sendJson(res, 200, { ok: false, message: 'Enter the server address and key first' }), true;
            try {
                const idx = await library.fetchIndex({ address, key, manifest, timeoutMs: 6000 });
                return sendJson(res, 200, { ok: true, name: idx.name, games: idx.games.length }), true;
            } catch (err) {
                return sendJson(res, 200, { ok: false, message: err.message }), true;
            }
        }
        if (route === 'GET /api/library/download') return sendJson(res, 200, { download: downloadSnapshot() }), true;
        if (route === 'POST /api/library/cancel') {
            if (download && download.state === 'running') download.controller.abort();
            return sendJson(res, 200, { download: downloadSnapshot() }), true;
        }
        if (route === 'POST /api/library/download') {
            const body = await readJson(req);
            if (download && download.state === 'running') return sendJson(res, 409, { error: 'busy', message: `Already downloading ${download.game.title}` }), true;
            const idx = await remoteIndex({ force: false, timeoutMs: 6000 });
            const game = idx && idx.games.find(g => g.path === body.path);
            if (!game) return sendJson(res, 404, { error: 'unknown', message: 'That game is not on the server any more' }), true;
            if (fs.existsSync(path.join(config.getRomsDir(), game.path))) return sendJson(res, 409, { error: 'EXISTS', message: 'That game is already on this computer' }), true;
            startDownload(game);
            return sendJson(res, 200, { download: downloadSnapshot() }), true;
        }
    } catch (err) {
        console.error(`[LIBRARY] ${route}: ${err.message}`);
        return sendJson(res, 500, { error: err.code || 'failed', message: err.message }), true;
    }
    return false;
}

// /api/saves/*. Returns true when it sent a response.
async function handleSaves(route, url, req, res) {
    const needGame = body => {
        const game = findGame(url.searchParams.get('path') || body.path);
        if (!game) throw new SaveError('UNKNOWN_GAME', 'That game is no longer in the library');
        return game;
    };
    try {
        if (route === 'POST /api/saves/sync') return sendJson(res, 200, await saves.syncAll()), true;
        if (route === 'GET /api/saves') {
            const game = needGame({});
            const supported = slotAdapters.has(game.emulator);
            if (!supported) return sendJson(res, 200, { supported: false, slots: [] }), true;
            return sendJson(res, 200, { supported: true, ...await saves.listSlots(game, roms.scanGames(config.getRomsDir(), manifest)) }), true;
        }
        const body = req.method === 'POST' ? await readJson(req) : {};
        if (route === 'POST /api/saves/create') return sendJson(res, 200, await saves.createSlot(needGame(body), body.name)), true;
        if (route === 'POST /api/saves/import') return sendJson(res, 200, await saves.importExisting(needGame(body), body.name)), true;
        if (route === 'POST /api/saves/rename') return sendJson(res, 200, await saves.renameSlot(needGame(body), body.slot, body.name)), true;
        if (route === 'POST /api/saves/delete') return sendJson(res, 200, await saves.deleteSlot(needGame(body), body.slot)), true;
        if (route === 'POST /api/saves/resolve') return sendJson(res, 200, await saves.resolve(needGame(body), body.slot, body.choice)), true;
        if (route === 'POST /api/saves/restore') return sendJson(res, 200, await saves.restore(needGame(body), body.slot, body.sha)), true;
        if (route === 'GET /api/saves/history') return sendJson(res, 200, { versions: await saves.history(needGame({}), url.searchParams.get('slot')) }), true;
    } catch (err) {
        const failure = saveFailure(err);
        console.error(`[SAVES] ${route}: ${err.message}`);
        return sendJson(res, failure.status, failure.body), true;
    }
    return false;
}

function createServer(onGameState) {
    return http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const route = `${req.method} ${url.pathname}`;

        if (url.pathname.startsWith('/api/')) {
            if (!allowed(req)) return sendJson(res, 403, { error: 'forbidden' });
            try {
                if (route === 'GET /api/games') {
                    if (startupValidation) {
                        await startupValidation;
                    }
                    const states = await emulatorStates();
                    const installed = new Set(states.emulators.filter(e => e.installed).map(e => e.id));
                    const { romsDir, scanned, validations } = await validateLibrary();
                    const covers = artworkFor(romsDir);
                    const records = await items.refreshFrom(scanned, romsDir);
                    await items.refreshMedia();
                    if (netdSupervisor.status().running) netSync.scheduleServe();
                    videoRoutes.enqueueFor(items.list().filter(r => r.root === 'media').map(r => ({ contentKey: r.contentKey, abs: path.join(config.getMediaDir(), ...r.path.split('/')) })));
                    if (!itemState.isMigrated()) itemState.importLegacy([...records.values()]);
                    for (const g of scanned) { const rec = records.get(g.path); if (rec) g.id = rec.id; }   // a moved game keeps its id, and so its cover
                    covers.ensure(scanned);
                    gamesById = new Map(scanned.map(g => [g.id, g]));
                    const games = scanned.map(g => {
                        const rec = records.get(g.path);
                        return {
                            ...g,
                            itemId: g.id,
                            kind: 'game',
                            categoryId: g.console,
                            contentKey: rec ? rec.contentKey : null,
                            installed: installed.has(g.emulator),
                            art: covers.find(g) ? `/api/art/${g.id}` : null,
                            validation: validations.get(g.path) || null
                        };
                    });
                    // Games that are on the other computer but not on this one
                    const theirs = await remoteIndex();
                    const have = new Set(scanned.map(g => g.path));
                    const onServer = theirs ? theirs.games.filter(g => !have.has(g.path)).map(g => ({ ...g, kind: 'game', categoryId: g.console, remote: true, installed: installed.has(g.emulator), art: null })) : [];
                    // Games and movies my other paired devices have (S6): shown when netd is already running, never starts it
                    const deviceTiles = await remoteDeviceTiles(records, installed);
                    if (deviceTiles.length) {
                        const bySha = new Set(deviceTiles.map(t => `${t.categoryId}/${t.fileName}`));
                        for (let k = onServer.length - 1; k >= 0; k--) if (bySha.has(`${onServer[k].categoryId}/${path.basename(onServer[k].path)}`)) onServer.splice(k, 1);   // same file offered by a device: show only the device tile
                    }
                    games.push(...onServer, ...deviceTiles.filter(t => t.kind === 'game'));
                    const mediaTiles = media.tiles();
                    mediaTiles.push(...deviceTiles.filter(t => t.kind !== 'game'));
                    // Games you have come first: starred, then backlog, then everything else; within each tier, most recently played first, then title.
                    for (const g of games) {
                        const rec = g.remote ? null : records.get(g.path);
                        const mark = rec ? itemState.getMark(rec) : 'none';
                        const isStar = mark === 'star';
                        const isBacklog = mark === 'backlog';
                        g.favorite = isStar;
                        g.backlog = isBacklog;
                        g.status = isStar ? 'star' : isBacklog ? 'backlog' : 'none';
                        g.lastPlayed = rec ? itemState.getLastPlayed(rec) : 0;
                    }
                    games.push(...mediaTiles);
                    const tierOf = g => (g.remote ? 3 : g.favorite ? 0 : g.backlog ? 1 : 2);
                    const groupOf = g => (g.remote ? 2 : (g.kind === 'movie' || g.kind === 'show') ? 1 : 0);
                    games.sort((a, b) => {
                        if (groupOf(a) !== groupOf(b)) return groupOf(a) - groupOf(b);
                        const tierDiff = tierOf(a) - tierOf(b);
                        if (tierDiff !== 0) {
                            return tierDiff;
                        }
                        const playedDiff = (b.lastPlayed || 0) - (a.lastPlayed || 0);
                        if (playedDiff !== 0) {
                            return playedDiff;
                        }
                        return a.title.localeCompare(b.title);
                    });
                    return sendJson(res, 200, { games, categories: buildCategories(manifest), romsDir, artPending: covers.pending(), server: theirs ? { name: theirs.name, offline: !!remote.error } : null });
                }
                if (route === 'GET /api/categories') return sendJson(res, 200, { schemaVersion: 1, categories: buildCategories(manifest) });
                if (route === 'GET /api/appearance') return sendJson(res, 200, { theme: config.getTheme() });
                if (route === 'POST /api/favorites') {
                    const body = await readJson(req);
                    let nextStatus = null;
                    if (typeof body.status === 'string' && config.GAME_STATUSES.includes(body.status)) {
                        nextStatus = body.status;
                    }
                    else if (typeof body.favorite === 'boolean') {
                        nextStatus = body.favorite ? 'star' : 'none';
                    }
                    let rec = typeof body.itemId === 'string' && body.itemId ? items.get(body.itemId) : null;
                    if (nextStatus && typeof body.itemId === 'string') {
                        // movies and shows: marks live in state.json only
                        const mrec = rec && rec.root === 'media' && rec.kind === 'movie' ? rec : (media.shows().some(s => s.id === body.itemId) ? { id: body.itemId, root: 'media' } : null);
                        if (mrec) { itemState.setMark(mrec, nextStatus); return sendJson(res, 200, { itemId: body.itemId, status: nextStatus, favorite: nextStatus === 'star', backlog: nextStatus === 'backlog' }); }
                    }
                    if (rec && rec.root !== 'games') rec = null;
                    const gamePath = rec ? rec.path : body.path;
                    if (typeof gamePath !== 'string' || !gamePath || !nextStatus) {
                        return sendJson(res, 400, { error: 'invalid', message: 'Send a game path and status (none, star, or backlog)' });
                    }
                    const local = roms.scanGames(config.getRomsDir(), manifest).some(g => g.path === gamePath);
                    if (nextStatus !== 'none' && !local) {
                        return sendJson(res, 400, { error: 'not_owned', message: 'Download the game before starring or adding it to backlog' });
                    }
                    rec = rec || items.byPath('games', gamePath);
                    if (rec) itemState.setMark(rec, nextStatus); else config.setGameStatus(gamePath, nextStatus);   // no record: a path that is no longer a game, only ever cleared
                    return sendJson(res, 200, { path: gamePath, status: nextStatus, favorite: nextStatus === 'star', backlog: nextStatus === 'backlog' });
                }
                if (route === 'POST /api/art/retry') {
                    const covers = artworkFor(config.getRomsDir());
                    return sendJson(res, 200, { cleared: covers.retryMisses() });
                }
                if (route === 'POST /api/games/validate') {
                    const { scanned, validations } = await validateLibrary({ clearCache: true });
                    let errors = 0;
                    for (const result of validations.values()) {
                        if (result.status === 'error') {
                            errors++;
                        }
                    }
                    return sendJson(res, 200, { count: scanned.length, errors });
                }
                if (route === 'POST /api/items/hash') {
                    let queued = 0;
                    for (const rec of items.list()) {
                        if (rec.root === 'games' && fullHashes.enqueue({ root: rec.root, path: rec.path, abs: path.join(config.getRomsDir(), ...rec.path.split('/')) })) queued++;
                    }
                    return sendJson(res, 200, { queued, ...fullHashes.progress() });
                }
                const it = url.pathname.match(/^\/api\/items\/(\w+)$/);
                if (req.method === 'GET' && it) {
                    const rec = items.get(it[1]);
                    if (!rec) return sendJson(res, 404, { error: 'not_found' });
                    return sendJson(res, 200, { item: rec, state: { mark: itemState.getMark(rec), lastPlayedAt: itemState.getLastPlayed(rec) } });
                }
                const a = url.pathname.match(/^\/api\/art\/(\w+)$/);
                if (req.method === 'GET' && a) {
                    const game = gamesById.get(a[1]);
                    const file = game && artworkFor(config.getRomsDir()).find(game);
                    if (!file) return sendJson(res, 404, { error: 'no artwork' });
                    res.writeHead(200, {
                        'Content-Type': contentTypes[path.extname(file)] || 'application/octet-stream',
                        'Cache-Control': 'no-cache'
                    });
                    return fs.createReadStream(file).pipe(res);
                }
                if (route === 'GET /api/sounds') {
                    sounds.ensureDir(config.soundsDir);
                    return sendJson(res, 200, { ...sounds.describe(config.soundsDir), settings: config.getSound() });
                }
                const snd = url.pathname.match(/^\/api\/sounds\/(effects|music)\/([^/]+)$/);
                if (req.method === 'GET' && snd) {
                    const file = sounds.resolve(config.soundsDir, snd[1], decodeURIComponent(snd[2]));
                    return file ? sounds.serve(req, res, file) : sendJson(res, 404, { error: 'no such sound' });
                }
                if (url.pathname.startsWith('/api/library')) {
                    const handled = await handleLibrary(route, req, res);
                    if (handled) return;
                }
                if (url.pathname.startsWith('/api/saves')) {
                    const handled = await handleSaves(route, url, req, res);
                    if (handled) return;
                }
                if (route === 'GET /api/admin') return sendJson(res, 200, admin.status({ platform: runner.platform }));
                if (route === 'POST /api/admin/password') {
                    // The administrator password from the menu's own keyboard (no keyboard needed); kept in memory for a while
                    const r = await admin.remember((await readJson(req)).password);
                    if (!r.ok) console.error(`[ADMIN] the password was not taken: ${r.reason}`);
                    return sendJson(res, r.ok ? 200 : 403, r.ok ? admin.status({ platform: runner.platform }) : { error: 'bad_password', message: `Not taken. The computer said: “${r.reason}”` });
                }
                if (url.pathname.startsWith('/api/system')) {
                    if (await handleSystem(route, req, res)) return;
                }
                if (url.pathname.startsWith('/api/joycon-helper')) {
                    if (await handleHelper(route, req, res)) return;
                }
                if (url.pathname.startsWith('/api/bluetooth')) {
                    if (await handleBluetooth(route, req, res)) return;
                }
                if (route === 'GET /api/wiimote/events') {
                    // A real Wii Remote's buttons for the menu window, as they change (see lib/wiimote.js)
                    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
                    if (runner.platform === 'win32') return res.end('data: {"remotes":[],"supported":false}\n\n');
                    const off = wiimoteReader.subscribe(remotes => res.write(`data: ${JSON.stringify({ remotes })}\n\n`));
                    const ping = setInterval(() => res.write(': still here\n\n'), 15000);
                    req.on('close', () => { clearInterval(ping); off(); });
                    return;
                }
                if (route === 'GET /api/daemon/menu-input') {
                    // The daemon's view of the controllers' menu buttons, as they change (the pause window's input)
                    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
                    const send = snapshot => res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
                    send(daemonMenuSnapshot());
                    daemonMenuListeners.add(send);
                    const ping = setInterval(() => res.write(': still here\n\n'), 15000);
                    req.on('close', () => { clearInterval(ping); daemonMenuListeners.delete(send); });
                    return;
                }
                if (route === 'POST /api/controllers/report') {
                    controllers.report((await readJson(req)).pads);      // Windows: the window says which gamepads it sees
                    return sendJson(res, 200, { ok: true });
                }
                if (route === 'GET /api/controllers') return sendJson(res, 200, controllersView());
                if (url.pathname.startsWith('/api/daemon')) {
                    if (await handleDaemon(route, req, res)) return;
                }
                if (url.pathname.startsWith('/api/players') || url.pathname.startsWith('/api/mappings') || /^\/api\/controllers\/(combine|split|remove)$/.test(url.pathname)) {
                    if (await handlePlayers(route, req, res)) return;
                }
                if (route === 'POST /api/controllers/apply') {
                    const states = await emulatorStates();
                    const ids = states.emulators.filter(e => e.installed).map(e => e.id);
                    return sendJson(res, 200, { setup: setupControllers(ids) });
                }
                if (route === 'GET /api/settings') {
                    return sendJson(res, 200, { romsDir: config.getRomsDir(), mediaDir: config.getMediaDir(), autoControllers: config.getAutoControllers(), switchTuning: config.getSwitchTuning(), launchFullscreen: config.getLaunchFullscreen(), sound: config.getSound(), pauseHold: config.getPauseHold(), theme: config.getTheme(), idle: config.getIdle(), media: config.getMediaPrefs(), import: config.getImportPrefs(), tmdb: { hasKey: !!config.getTmdbKey() }, build: buildInfo.readBuildInfo(), ...await emulatorStates() });
                }
                if (route === 'POST /api/settings') {
                    const body = await readJson(req);
                    if (body.romsDir !== undefined) {
                        if (typeof body.romsDir !== 'string' || !path.isAbsolute(body.romsDir)) {
                            return sendJson(res, 400, { error: 'romsDir must be an absolute path' });
                        }
                        fs.mkdirSync(body.romsDir, { recursive: true });
                        config.setRomsDir(body.romsDir);
                        roms.createDefaultFolders(config.getRomsDir(), manifest);
                    }
                    if (body.mediaDir !== undefined) {
                        if (typeof body.mediaDir !== 'string' || !path.isAbsolute(body.mediaDir)) {
                            return sendJson(res, 400, { error: 'mediaDir must be an absolute path' });
                        }
                        fs.mkdirSync(body.mediaDir, { recursive: true });
                        config.setMediaDir(body.mediaDir);
                    }
                    if (body.media && typeof body.media === 'object') config.setMediaPrefs(body.media);
                    if (body.import && typeof body.import === 'object') config.setImportPrefs(body.import);
                    if (typeof body.autoControllers === 'boolean') config.setAutoControllers(body.autoControllers);
                    if (typeof body.switchTuning === 'boolean') config.setSwitchTuning(body.switchTuning);
                    if (body.launchFullscreen !== undefined) {
                        if (typeof body.launchFullscreen !== 'boolean') {
                            return sendJson(res, 400, { error: 'invalid', message: 'launchFullscreen must be a boolean' });
                        }
                        config.setLaunchFullscreen(body.launchFullscreen);
                    }
                    if (body.theme !== undefined) {
                        if (!config.THEMES.includes(body.theme)) return sendJson(res, 400, { error: 'invalid', message: 'The theme is system, light or dark' });
                        config.setTheme(body.theme);
                    }
                    if (body.pauseHold !== undefined) {
                        if (!config.PAUSE_HOLD_STEPS.includes(Number(body.pauseHold))) return sendJson(res, 400, { error: 'invalid', message: 'The hold time is 0 to 2 seconds in half-second steps' });
                        config.setPauseHold(body.pauseHold);
                    }
                    if (body.sound && typeof body.sound === 'object') config.setSound(body.sound);
                    if (body.idle && typeof body.idle === 'object') config.setIdle(body.idle);
                    return sendJson(res, 200, { romsDir: config.getRomsDir(), autoControllers: config.getAutoControllers(), launchFullscreen: config.getLaunchFullscreen() });
                }
                if (req.method === 'GET' && url.pathname === '/api/setup') {
                    const st = await setupFlow.status();
                    return sendJson(res, 200, { ...st, packaged: !!(process.env.APPIMAGE || __dirname.includes('app.asar') || process.env.PORTABLE_EXECUTABLE_DIR) });
                }
                const su = url.pathname.match(/^\/api\/setup\/(roms|appimage|done)$/);
                if (req.method === 'POST' && su) {
                    try { return sendJson(res, 200, { ...setupFlow.run(su[1]), ...await setupFlow.status() }); }
                    catch (err) { return sendJson(res, err.code === 'invalid' || err.code === 'missing' ? 400 : 500, { error: err.code || 'failed', message: err.message }); }
                }
                const m = url.pathname.match(/^\/api\/emulators\/([\w-]+)\/(install|uninstall)$/);
                if (req.method === 'POST' && m) {
                    const emu = emulatorsById.get(m[1]);
                    if (!emu) return sendJson(res, 404, { error: 'unknown emulator' });
                    if (runner.manual && !runner.canInstall(emu)) return sendJson(res, 409, { error: 'manual', message: 'On Windows, put the emulator in the emulators folder, or use Locate' });
                    if (!await runner.available()) return sendJson(res, 409, { error: 'flatpak_missing' });
                    return sendJson(res, 200, startJob(emu, m[2]));
                }
                const loc = url.pathname.match(/^\/api\/emulators\/([\w-]+)\/locate$/);
                if (req.method === 'POST' && loc) {
                    const emu = emulatorsById.get(loc[1]);
                    if (!emu) return sendJson(res, 404, { error: 'unknown emulator' });
                    const body = await readJson(req);
                    const file = typeof body.path === 'string' ? body.path : '';
                    if (file && !(path.isAbsolute(file) && fs.existsSync(file) && fs.statSync(file).isFile())) {
                        return sendJson(res, 400, { error: 'invalid', message: 'That file does not exist' });
                    }
                    config.setEmulatorPath(emu.id, file);       // an empty path forgets the choice
                    return sendJson(res, 200, await emulatorStates());
                }
                const o = url.pathname.match(/^\/api\/emulators\/([\w-]+)\/open$/);
                if (req.method === 'POST' && o) {
                    const result = await openEmulator(o[1], onGameState);
                    return sendJson(res, result.status, result.body);
                }
                const j = url.pathname.match(/^\/api\/jobs\/(\d+)$/);
                if (req.method === 'GET' && j) {
                    const job = jobs.get(j[1]);
                    return job ? sendJson(res, 200, job) : sendJson(res, 404, { error: 'unknown job' });
                }
                if (route === 'POST /api/launch') {
                    const body = await readJson(req);
                    autoRetried = null;
                    const result = await launchGame(body.path, body.slot, onGameState);
                    return sendJson(res, result.status, result.body);
                }
                if (route === 'GET /api/status') {
                    const error = lastError;
                    lastError = null;
                    // Whether the controllers now differ from what the running game started with (it needs a Reset to use them)
                    const controllersChanged = !!(current && current.plan && controllerPlan(current.emulator, current.game) !== current.plan);
                    return sendJson(res, 200, { running: !!current || restarting, controllersChanged, daemonConnected: daemonBridge.daemonConnected, homeOverlayRequestedAt, game: current && { emulator: current.emulator, path: current.path }, paused: !!(current && current.paused), frozen: !!(current && current.frozenPids && current.frozenPids.length), error, sync: saves.activity() });
                }
                if (route === 'POST /api/game/resume') { resumeGame(); return sendJson(res, 200, { ok: true }); }
                if (route === 'POST /api/game/pause-combo') { padCombo(!!(await readJson(req)).held); return sendJson(res, 200, { ok: true }); }
                if (route === 'POST /api/game/quit') { restartTarget = null; restarting = false; stopCurrent(); return sendJson(res, 200, { ok: true }); }
                if (route === 'POST /api/game/restart') {
                    if (!restartCurrent()) return sendJson(res, 409, { error: 'nothing_running', message: 'No game is running' });
                    return sendJson(res, 200, { ok: true });
                }
                if (url.pathname.startsWith('/api/import/') || route === 'GET /api/fs/list') {
                    const sub = url.pathname.replace('/api/import/', '');
                    try {
                        if (route === 'GET /api/fs/list') return sendJson(res, 200, fsbrowse.list(url.searchParams.get('path') || ''));
                        if (route === 'GET /api/import/watched') return sendJson(res, 200, { folders: importer.listWatched(), mediaDir: config.getMediaDir(), romsDir: config.getRomsDir() });
                        if (route === 'POST /api/import/watched/add') { const b = await readJson(req); return sendJson(res, 200, { folder: importer.addWatched(b.path) }); }
                        if (route === 'POST /api/import/watched/remove') { const b = await readJson(req); return sendJson(res, 200, { removed: importer.removeWatched(b.id) }); }
                        if (route === 'POST /api/import/scan') {
                            const b = await readJson(req).catch(() => ({}));
                            const r = await importer.scan();
                            // The menu asks for this when it opens and when Import opens: what is sure goes to the library by itself
                            if (b && b.auto && config.getImportPrefs().autoSort && !importer.isRunning()) {
                                const sure = importer.review().candidates.filter(c => c.decision === 'move' && c.dest && c.duplicateOf == null).length;
                                if (sure) { importer.commit({ noTrash: true }); r.sorting = sure; }
                            }
                            return sendJson(res, 200, r);
                        }
                        if (route === 'GET /api/import/review') return sendJson(res, 200, importer.review());
                        if (route === 'POST /api/import/review/decide') {
                            const b = await readJson(req);
                            const c = importer.decide(b.id, b.patch || {});
                            return c ? sendJson(res, 200, { candidate: c }) : sendJson(res, 404, { error: 'not_found' });
                        }
                        if (route === 'POST /api/import/review/commit') {
                            const b = await readJson(req).catch(() => ({}));
                            const opts = b && Array.isArray(b.ids) ? { ids: b.ids.map(String) } : {};
                            if (b && b.wait) return sendJson(res, 200, await importer.commit(opts));
                            importer.commit(opts);
                            return sendJson(res, 202, { started: true });
                        }
                        if (route === 'POST /api/import/cancel') { importer.cancel(); return sendJson(res, 200, { ok: true }); }
                        if (route === 'GET /api/import/recent') return sendJson(res, 200, { recent: importer.recent(), progress: importer.progress() });
                        if (route === 'POST /api/import/undo') { const b = await readJson(req); await importer.undo(b.job); return sendJson(res, 200, { ok: true }); }
                    } catch (err) {
                        const status = { invalid: 400, forbidden: 403, missing: 404, unreadable: 404 }[err.code] || 500;
                        return sendJson(res, status, { error: err.code || 'failed', message: err.message });
                    }
                }
                if (route === 'POST /api/video/ffmpeg/install') {
                    if (isGameRunning()) return sendJson(res, 409, { error: 'busy', message: 'Wait until the game is closed' });
                    if (process.platform !== 'win32') return sendJson(res, 400, { error: 'manual', message: manifest.tools.ffmpeg.linux.hint });
                    const id = String(nextJob++);
                    const job = { id, kind: 'ffmpeg', state: 'running', lines: [] };
                    jobs.set(id, job);
                    installFfmpeg({ tool: manifest.tools.ffmpeg, toolsDir: ffmpegToolsDir, onLine: line => { job.lines = [...job.lines, line].slice(-15); } })
                        .then(async code => { if (code === 0) await ffmpegTool.find({ force: true }); job.state = code === 0 ? 'done' : 'error'; });
                    return sendJson(res, 200, job);
                }
                if (route === 'POST /api/video/ffmpeg/locate') {
                    const b = await readJson(req);
                    if (!b.path) { config.setFfmpegDir(''); await ffmpegTool.find({ force: true }); return sendJson(res, 200, { ok: true }); }
                    if (typeof b.path !== 'string' || !path.isAbsolute(b.path)) return sendJson(res, 400, { error: 'invalid', message: 'Pick the ffmpeg program or its folder' });
                    let dir = b.path;
                    try { if (fs.statSync(dir).isFile()) dir = path.dirname(dir); } catch { return sendJson(res, 400, { error: 'invalid', message: 'That path does not exist' }); }
                    const exe = n => path.join(dir, process.platform === 'win32' ? `${n}.exe` : n);
                    if (!fs.existsSync(exe('ffmpeg')) || !fs.existsSync(exe('ffprobe'))) return sendJson(res, 400, { error: 'invalid', message: 'That folder needs both ffmpeg and ffprobe' });
                    config.setFfmpegDir(dir);
                    const found = await ffmpegTool.find({ force: true });
                    if (!found) { config.setFfmpegDir(''); return sendJson(res, 400, { error: 'invalid', message: 'That ffmpeg did not start' }); }
                    return sendJson(res, 200, { ok: true, version: found.version });
                }
                if (route === 'POST /api/devices/fix-perms') {
                    // netd re-applies its file modes when it loads, so a restart is the fix
                    try { await netdSupervisor.stop(); await netdSupervisor.ensure(); } catch { /* reported by the check */ }
                    return sendJson(res, 200, { ok: true, mode: identityModeOk() });
                }
                if (route === 'GET /api/fixit') return sendJson(res, 200, { checks: await fixit.list() });
                if (url.pathname.startsWith('/api/keys/') && await keysRoutes.handle(route, url, req, res)) return;
                if (url.pathname.startsWith('/api/devices/') || url.pathname.startsWith('/api/downloads')) {
                    if (await deviceRoutes.handle(route, url, req, res)) return;
                }
                if (url.pathname.startsWith('/api/media/') || url.pathname.startsWith('/api/video/')) {
                    if (await media.handle(route, url, req, res)) return;
                    if (await videoRoutes.handle(route, url, req, res)) return;
                }
                if (route === 'POST /api/process-roms') {
                    return sendJson(res, 200, await processRoms());
                }
                return sendJson(res, 404, { error: 'not found' });
            } catch (err) {
                console.error(`[API ERROR] ${route}: ${err.message}`);
                return sendJson(res, 500, { error: err.message });
            }
        }

        // Static UI files
        let urlPath;
        try {
            urlPath = decodeURIComponent(url.pathname);
        } catch {
            res.writeHead(400);
            return res.end('Bad Request');
        }
        const filePath = path.join(__dirname, urlPath === '/' ? 'index.html' : urlPath);
        const scriptOutsideAssets = path.extname(filePath) === '.js' && !filePath.startsWith(path.join(__dirname, 'assets') + path.sep);
        if (!filePath.startsWith(__dirname + path.sep) || !contentTypes[path.extname(filePath)] || scriptOutsideAssets) {
            res.writeHead(404);
            return res.end('Not Found');
        }
        fs.readFile(filePath, (err, content) => {
            if (err) {
                res.writeHead(404);
                res.end('Not Found');
            } else {
                res.writeHead(200, { 'Content-Type': contentTypes[path.extname(filePath)] });
                res.end(content);
            }
        });
    });
}

let activeHttpServer = null;

// Starts the server on localhost only. port 0 picks a free port.
function start({ port = 3000, onGameState, onPause, onRestart, onActivity, onMediaPlaying, mediaPlayingMs, packagedUpdater: packaged, secretWrap } = {}) {
    if (secretWrap) netdSecretWrap = secretWrap;
    if (onGameState) appGameState = onGameState;
    if (onMediaPlaying) mediaPlayingHook = onMediaPlaying;
    if (mediaPlayingMs > 0) mediaPlayingTimeout = mediaPlayingMs;
    if (packaged !== undefined) packagedUpdater = packaged || null;
    if (onPause) pauseHook = onPause;
    if (onRestart) restartHook = onRestart;
    if (onActivity) activityHook = onActivity;
    return new Promise((resolve, reject) => {
        const server = createServer(onGameState);
        activeHttpServer = server;
        server.on('error', reject);
        server.on('close', () => {
            if (activeHttpServer === server) {
                daemonBridge.disconnect();
                devices.stop().catch(() => {});
            }
        });
        server.listen(port, '127.0.0.1', () => {
            const actual = server.address().port;
            console.log(`Menu running at: http://localhost:${actual}`);
            console.log(`ROMs folder: ${config.getRomsDir()}`);
            if (process.env.EMU_NO_DAEMON !== '1') {
                daemonBridge.client.connect().catch(() => {});
            }
            validationCache.clear();
            const importingPromise = processRoms(); // pick up any zips dropped in while the app was closed
            startupValidation = Promise.resolve(importingPromise)
                .then(() => validateLibrary())
                .catch(() => null)
                .finally(() => {
                    startupValidation = null;
                });
            forgetBetterJoy();
            if (helper.supported) { refreshHelper(); setInterval(refreshHelper, 3000).unref(); }
            if (system.refreshKiosk()) console.log('[SYSTEM] kiosk mode now starts the menu again if it closes by accident');
            system.refreshKioskSettings().catch(() => {});
            watchControllers();
            if (netdSupervisor.hasIdentity()) netdSupervisor.ensure().catch(() => {});
            applyShareSettings().then(err => err && console.error(`[LIBRARY] ${err}`));
            saves.startAutoSync(); // retries any save queued while offline, without needing a restart or manual refresh
            resolve({ server, port: actual });
        });
    });
}

// Controllers being used (any button, a stick pushed): the idle timer starts again, a dark screen comes back, and the app
// is told (kiosk mode brings the menu to the front when it is not). Read from the joystick devices and the Wii Remotes, so
// it works whatever window has the focus.
const idle = idleLib.createIdle({
    getSettings: () => config.getIdle(),
    gameRunning: () => isGameRunning() || mediaPlaying(),
    sleep: async () => { const r = await system.power('sleep'); if (!r.ok) console.error(`[IDLE] could not sleep: ${r.message}`); },
    log: console.log
});
let watchingControllers = false;
function watchControllers() {
    if (watchingControllers || runner.platform === 'win32' || process.env.EMU_NO_HOTKEY) return;
    watchingControllers = true;
    const used = () => { idle.controllerUsed(); try { activityHook(); } catch { /* the window is gone */ } };
    hotkey.watchActivity(used);
    let before = '';
    wiimoteReader.subscribe(remotes => {
        const now = JSON.stringify(remotes.map(r => r.buttons));
        if (now !== before && remotes.some(r => r.buttons.length)) used();
        before = now;
    });
    setInterval(() => idle.tick().catch(() => {}), 15000).unref();
}

// A movie is playing while the player's last progress report said playing and is under 30 s old (it reports every few
// seconds; a closed tab or a crashed player stops reporting). The idle timer waits while one plays, and the app is told on
// each change so it can keep the display awake. Background jobs still only wait for games.
let mediaPlayingTimeout = Number(process.env.EMU_MEDIA_PLAYING_MS) > 0 ? Number(process.env.EMU_MEDIA_PLAYING_MS) : 30000;
let lastPlayingAt = 0;
let mediaPlayingNow = false;
let mediaPlayingTimer = null;
const mediaPlaying = () => lastPlayingAt > 0 && Date.now() - lastPlayingAt < mediaPlayingTimeout;
function refreshMediaPlaying() {
    const now = mediaPlaying();
    if (now && !mediaPlayingTimer) {
        mediaPlayingTimer = setInterval(refreshMediaPlaying, Math.min(10000, mediaPlayingTimeout));
        mediaPlayingTimer.unref();
    } else if (!now && mediaPlayingTimer) {
        clearInterval(mediaPlayingTimer);
        mediaPlayingTimer = null;
    }
    if (now === mediaPlayingNow) return;
    mediaPlayingNow = now;
    try { mediaPlayingHook(now); } catch (err) { console.error(`[MEDIA] playing hook failed: ${err.message}`); }
}
function mediaProgress(playing) {
    lastPlayingAt = playing ? Date.now() : 0;
    refreshMediaPlaying();
}

// Whether a game (or an emulator's own window) is up: the app keeps its window on screen only when not
const isGameRunning = () => !!current || launching || restarting;

// The AppImage got a new file name in an update: kiosk mode's launcher follows it
const followAppImage = file => system.followAppImage(file);

module.exports = { start, isGameRunning, daemonBridge, followAppImage };

if (require.main === module) {
    start({ port: Number(process.env.PORT) || 3000 }).catch(err => {
        console.error(err.message);
        process.exit(1);
    });
}
