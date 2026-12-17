const fs = require('fs');
const os = require('os');
const path = require('path');

const platformLib = require('./platform');

const configFile = path.join(platformLib.configDir(), 'config.json');

// Every setting is one key of config.json, and every change reads the whole file, changes its key and writes it all back. So
// a file that cannot be read must never count as empty: the next change would write it back with only that one key, and
// favorites, players and everything else would be gone. It is written to a new file that then replaces the old one in one
// step (so nobody ever reads it half-written, not even another copy of the menu), the previous one is kept as config.json.bak,
// and a file that cannot be read falls back to the last one that could (this run's, else the backup).
const backupFile = `${configFile}.bak`;
let lastGood = null;

function readJson(file) {
    const text = fs.readFileSync(file, 'utf8');
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not a settings object');
    return value;
}

function load() {
    try {
        lastGood = readJson(configFile);
        return { ...lastGood };
    } catch (err) {
        if (err.code === 'ENOENT') { lastGood = null; return {}; }      // first start, or deleted on purpose to start over
        if (lastGood) return { ...lastGood };
        try { lastGood = readJson(backupFile); console.error(`[CONFIG] ${configFile} could not be read (${err.message}); using ${backupFile}`); return { ...lastGood }; } catch { /* no backup either */ }
        return {};
    }
}

function save(cfg) {
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    const text = JSON.stringify(cfg, null, 2);
    const tmp = `${configFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });   // holds the library access keys
    try { if (fs.existsSync(configFile)) { readJson(configFile); fs.copyFileSync(configFile, backupFile); fs.chmodSync(backupFile, 0o600); } } catch { /* keep the older backup rather than a broken file */ }
    fs.renameSync(tmp, configFile);
    lastGood = JSON.parse(text);
}

// From a source checkout the ROMs live in <repo>/roms (the original layout);
// the packaged AppImage is read-only, so it defaults to ~/ROMs instead.
function defaultRomsDir() {
    const packaged = __dirname.includes('app.asar') || process.env.APPIMAGE;
    return packaged
        ? path.join(os.homedir(), 'ROMs')
        : path.resolve(__dirname, '..', '..', 'roms');
}

function getRomsDir() {
    return path.resolve(process.env.ROMS_DIR || load().romsDir || defaultRomsDir());
}

function setRomsDir(dir) {
    save({ ...load(), romsDir: path.resolve(dir) });
}

// Movies and shows live in their own root so the emulators are never given access to them. Packaged: the user's
// Videos folder; source checkout: <repo>/media.
function defaultMediaDir() {
    const packaged = __dirname.includes('app.asar') || process.env.APPIMAGE;
    return packaged
        ? path.join(os.homedir(), 'Videos', 'Emulator Menu')
        : path.resolve(__dirname, '..', '..', 'media');
}

function getMediaDir() {
    return path.resolve(process.env.MEDIA_DIR || load().mediaDir || defaultMediaDir());
}

function setMediaDir(dir) {
    save({ ...load(), mediaDir: path.resolve(dir) });
}

// Auto-configuring emulator controllers before a game starts is on unless turned off
function getAutoControllers() {
    return load().autoControllers !== false;
}

function setAutoControllers(on) {
    save({ ...load(), autoControllers: !!on });
}

// Ryujinx's settings for smoother play (lib/ryujinxtune.js) are written before each Switch game unless turned off
function getSwitchTuning() {
    return load().switchTuning !== false;
}

function setSwitchTuning(on) {
    save({ ...load(), switchTuning: !!on });
}

// Menu opens in full screen when launched unless turned off in Settings
function getLaunchFullscreen() {
    return load().launchFullscreen !== false;
}

function setLaunchFullscreen(on) {
    save({ ...load(), launchFullscreen: !!on });
}

// Light or dark look: 'system' (follow the computer's setting), 'light' or 'dark'
const THEMES = ['system', 'light', 'dark'];
function getTheme() {
    const t = load().theme;
    return THEMES.includes(t) ? t : 'system';
}

function setTheme(theme) {
    if (THEMES.includes(theme)) save({ ...load(), theme });
}

// Movies: autoplay of the next episode, and the owner's own TMDB key (v3 key or v4 read token). The key is never sent to the
// page (GET /api/settings only says whether one is saved) and never logged.
function getMediaPrefs() {
    const m = load().media || {};
    return { autoplayNext: m.autoplayNext !== false, layout: m.layout === 'shelf' ? 'shelf' : 'rows', autoDone: m.autoDone !== false };
}
function setMediaPrefs(prefs) {
    const cur = load();
    save({ ...cur, media: { ...(cur.media || {}),
        ...(typeof prefs.autoplayNext === 'boolean' ? { autoplayNext: prefs.autoplayNext } : {}),
        ...(prefs.layout === 'rows' || prefs.layout === 'shelf' ? { layout: prefs.layout } : {}),
        ...(typeof prefs.autoDone === 'boolean' ? { autoDone: prefs.autoDone } : {}) } });
}
// Import: sort what the importer is sure about by itself (default on)
function getImportPrefs() { return { autoSort: (load().import || {}).autoSort !== false }; }
function setImportPrefs(prefs) {
    const cur = load();
    save({ ...cur, import: { ...(cur.import || {}), ...(typeof prefs.autoSort === 'boolean' ? { autoSort: prefs.autoSort } : {}) } });
}
// A folder holding ffmpeg and ffprobe that the owner picked ("Locate"); '' forgets it
function getFfmpegDir() {
    const d = (load().video || {}).ffmpegDir;
    return typeof d === 'string' ? d : '';
}
function setFfmpegDir(dir) {
    const cur = load();
    const video = { ...(cur.video || {}) };
    if (dir) video.ffmpegDir = String(dir); else delete video.ffmpegDir;
    save({ ...cur, video });
}
function getTmdbKey() {
    const k = (load().tmdb || {}).key;
    return typeof k === 'string' ? k : '';
}
function setTmdbKey(key) {
    const cur = load();
    const tmdb = { ...(cur.tmdb || {}) };
    if (key) tmdb.key = String(key).trim(); else delete tmdb.key;
    save({ ...cur, tmdb });
}

// How long Back + Start is held in a game to open the pause menu: 0 to 2 seconds in half-second steps
const PAUSE_HOLD_STEPS = [0, 0.5, 1, 1.5, 2];
function getPauseHold() {
    const v = Number(load().pauseHold);
    return load().pauseHold !== undefined && PAUSE_HOLD_STEPS.includes(v) ? v : 1.5;
}

function setPauseHold(seconds) {
    if (PAUSE_HOLD_STEPS.includes(Number(seconds))) save({ ...load(), pauseHold: Number(seconds) });
}

// What happens when nobody uses the computer for a while, in the menu (see lib/idle.js): off, screen off, or sleep
const IDLE_ACTIONS = ['off', 'screen', 'sleep'];
const IDLE_MINUTES = [10, 15, 30, 60];
function getIdle() {
    const v = load().idle || {};
    return { action: IDLE_ACTIONS.includes(v.action) ? v.action : 'off', minutes: IDLE_MINUTES.includes(Number(v.minutes)) ? Number(v.minutes) : 30 };
}
function setIdle(next) {
    const cur = getIdle();
    const action = IDLE_ACTIONS.includes(next && next.action) ? next.action : cur.action;
    const minutes = IDLE_MINUTES.includes(Number(next && next.minutes)) ? Number(next.minutes) : cur.minutes;
    save({ ...load(), idle: { action, minutes } });
}

// Favourite and backlog games, by their path under the ROMs folder (so a game keeps its tier when its picture or title changes)
const GAME_STATUSES = ['none', 'star', 'backlog'];

function isValidGamePath(gamePath) {
    return typeof gamePath === 'string' && gamePath.length > 0 && gamePath.length <= 500;
}

function getFavorites() {
    const list = load().favorites;
    return Array.isArray(list) ? list.filter(x => typeof x === 'string') : [];
}

function getBacklog() {
    const list = load().backlog;
    return Array.isArray(list) ? list.filter(x => typeof x === 'string') : [];
}

function setGameStatus(gamePath, status) {
    if (!isValidGamePath(gamePath) || !GAME_STATUSES.includes(status)) {
        return false;
    }
    const cfg = load();
    const favorites = (Array.isArray(cfg.favorites) ? cfg.favorites : []).filter(x => typeof x === 'string' && x !== gamePath);
    const backlog = (Array.isArray(cfg.backlog) ? cfg.backlog : []).filter(x => typeof x === 'string' && x !== gamePath);
    if (status === 'star') {
        favorites.push(gamePath);
    }
    else if (status === 'backlog') {
        backlog.push(gamePath);
    }
    save({ ...cfg, favorites, backlog });
    return true;
}

function setFavorite(gamePath, on) {
    setGameStatus(gamePath, on ? 'star' : 'none');
}

function setBacklog(gamePath, on) {
    setGameStatus(gamePath, on ? 'backlog' : 'none');
}

function getLastPlayed() {
    const raw = load().lastPlayed;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {};
    }
    const result = {};
    for (const [gamePath, timestamp] of Object.entries(raw)) {
        if (isValidGamePath(gamePath) && typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0) {
            result[gamePath] = Math.round(timestamp);
        }
    }
    return result;
}

function recordLastPlayed(gamePath, timestamp = Date.now()) {
    if (!isValidGamePath(gamePath) || typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) {
        return false;
    }
    const cfg = load();
    const current = getLastPlayed();
    current[gamePath] = Math.round(timestamp);
    save({ ...cfg, lastPlayed: current });
    return true;
}

// How many Wii Remotes to use as real remotes in Dolphin (0-4); they take the first Wii Remote slots
function getWiiRemotes() {
    const n = Number(load().wiiRemotes);
    return Number.isInteger(n) && n >= 0 && n <= 4 ? n : 0;
}

function setWiiRemotes(n) {
    if (Number.isInteger(n) && n >= 0 && n <= 4) save({ ...load(), wiiRemotes: n });
}

// Which controller each of the four players uses, and which mapping (see players.js)
function getPlayers() {
    return require('./players').normalize(load().players);
}

function setPlayers(players) {
    save({ ...load(), players: require('./players').normalize(players) });
}

// Switch controllers the person has put together (or taken apart again), see controllers.combine.
// Pairs are lists of two controller keys.
function pairList(list) {
    return (Array.isArray(list) ? list : []).filter(p => Array.isArray(p) && p.length === 2 && p.every(k => typeof k === 'string' && k.length > 0 && k.length <= 450)).slice(0, 16).map(p => [p[0], p[1]]);
}

function getJoyconPairs() {
    const cfg = load().joyconPairs || {};
    return { merges: pairList(cfg.merges), splits: pairList(cfg.splits), auto: cfg.auto !== false };
}

function setJoyconPairs(next) {
    const now = getJoyconPairs();
    save({ ...load(), joyconPairs: { merges: pairList(next.merges ?? now.merges), splits: pairList(next.splits ?? now.splits), auto: typeof next.auto === 'boolean' ? next.auto : now.auto } });
}

// The Joy-Con helper (joycond, Linux) was turned on from the menu. Stored as "betterjoy" for the config files written when
// Windows had BetterJoy as its helper.
function getJoyconHelper() {
    return { enabled: !!(load().betterjoy || {}).enabled };
}

function setJoyconHelper(next) {
    if (typeof next.enabled === 'boolean') save({ ...load(), betterjoy: { ...(load().betterjoy || {}), enabled: next.enabled } });
}

const clamp01 = (v, fallback) => (typeof v === 'number' && v >= 0 && v <= 1 ? v : fallback);

function getSound() {
    const cfg = load();
    return {
        enabled: cfg.soundEnabled !== false,
        sfxVolume: clamp01(cfg.sfxVolume, 0.7),
        musicVolume: clamp01(cfg.musicVolume, 0.35)
    };
}

// Accepts any of {enabled, sfxVolume, musicVolume}; invalid values are ignored
function setSound(next) {
    const cfg = load();
    if (typeof next.enabled === 'boolean') cfg.soundEnabled = next.enabled;
    if (clamp01(next.sfxVolume, null) !== null) cfg.sfxVolume = next.sfxVolume;
    if (clamp01(next.musicVolume, null) !== null) cfg.musicVolume = next.musicVolume;
    save(cfg);
}

// Cloud saves go to the "saves" branch of their own private repository, so the token that can write to it can touch
// nothing else. (cloudRepoUrl in config.json overrides it.)
const SAVES_REPO_URL = 'https://github.com/aidankeighron/all-in-one-emulator-saves.git';

function getCloud() {
    const cfg = load();
    const repoUrl = cfg.cloudRepoUrl || SAVES_REPO_URL;
    return { enabled: !!repoUrl, repoUrl, deviceName: cfg.deviceName || '' };
}

// An access token for pushing saves over https, for computers where git has no stored sign-in: cloudToken in
// config.json, else GITHUB_TOKEN / GH_TOKEN, else whatever the GitHub CLI (gh auth login) holds
// cloud-token.txt beside the program (kept out of git): the way to hand a token to someone along with a zipped copy
function tokenFile() {
    for (const dir of [path.resolve(__dirname, '..', '..'), path.dirname(configFile)]) {
        try { const t = fs.readFileSync(path.join(dir, 'cloud-token.txt'), 'utf8').trim(); if (t) return t; } catch { /* none here */ }
    }
    return '';
}

async function getCloudToken() {
    const cfg = load();
    const direct = cfg.cloudToken || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || tokenFile();
    if (direct) return String(direct).trim();
    return new Promise(resolve => {
        require('child_process').execFile('gh', ['auth', 'token'], { timeout: 5000, encoding: 'utf8' }, (err, out) => resolve(err ? null : String(out).trim() || null));
    });
}

// Sharing this computer's games, and the other computer whose games to show
function getLibrary() {
    const cfg = load();
    return {
        sharing: { enabled: !!cfg.libShare, port: Number(cfg.libPort) || 8765, key: cfg.libKey || '' },
        remote: { address: cfg.libAddress || '', key: cfg.libRemoteKey || '' }
    };
}

function setLibrary(next) {
    const cfg = load();
    const sh = next.sharing || {};
    if (typeof sh.enabled === 'boolean') cfg.libShare = sh.enabled;
    if (Number.isInteger(sh.port) && sh.port >= 1024 && sh.port <= 65535) cfg.libPort = sh.port;
    if (typeof sh.key === 'string') cfg.libKey = sh.key;
    const rm = next.remote || {};
    if (typeof rm.address === 'string') cfg.libAddress = rm.address.trim();
    if (typeof rm.key === 'string') cfg.libRemoteKey = rm.key.trim();
    save(cfg);
}

const libraryCacheFile = path.join(path.dirname(configFile), 'library-cache.json');
const itemsDir = path.join(path.dirname(configFile), 'items');
const importDir = path.join(path.dirname(configFile), 'import');
const validationCacheFile = path.join(path.dirname(configFile), 'validation-cache.json');

// First-run setup: shown until finished once
function getSetupDone() { return load().setupDone === true; }
function setSetupDone(v) { save({ ...load(), setupDone: !!v }); }

// Windows: where each emulator's program is, when the person chose it with "Locate"
function getEmulatorPaths() {
    return load().emulatorPaths || {};
}

// Windows: a zip address to install an emulator from, when the built-in sources don't work (emulatorUrls in config.json)
function getEmulatorUrls() {
    const urls = load().emulatorUrls;
    return urls && typeof urls === 'object' ? urls : {};
}

function setEmulatorPath(id, file) {
    const cfg = load();
    cfg.emulatorPaths = { ...cfg.emulatorPaths };
    if (file) cfg.emulatorPaths[id] = file; else delete cfg.emulatorPaths[id];
    save(cfg);
}

// Windows: a folder where unpacked emulators are found without any setup
const emulatorsDir = path.join(path.dirname(configFile), 'emulators');

const mappingsDir = path.join(path.dirname(configFile), 'mappings');

const artworkDir = path.join(path.dirname(configFile), 'artwork');
const soundsDir = process.env.SOUNDS_DIR || path.join(path.dirname(configFile), 'sounds');

module.exports = { getImportPrefs, setImportPrefs, getFfmpegDir, setFfmpegDir, getMediaPrefs, setMediaPrefs, getTmdbKey, setTmdbKey, getSetupDone, setSetupDone, getMediaDir, setMediaDir, defaultMediaDir, importDir, getIdle, setIdle, IDLE_ACTIONS, IDLE_MINUTES, getRomsDir, setRomsDir, getAutoControllers, setAutoControllers, getSwitchTuning, setSwitchTuning, getLaunchFullscreen, setLaunchFullscreen, getWiiRemotes, setWiiRemotes, getTheme, setTheme, THEMES, getPauseHold, setPauseHold, PAUSE_HOLD_STEPS, GAME_STATUSES, getFavorites, setFavorite, getBacklog, setBacklog, setGameStatus, getLastPlayed, recordLastPlayed, getPlayers, setPlayers, getJoyconPairs, setJoyconPairs, getJoyconHelper, setJoyconHelper, getSound, setSound, getCloud, getCloudToken, getLibrary, setLibrary, libraryCacheFile, itemsDir, validationCacheFile, getEmulatorPaths, getEmulatorUrls, setEmulatorPath, emulatorsDir, configFile, mappingsDir, artworkDir, soundsDir };
