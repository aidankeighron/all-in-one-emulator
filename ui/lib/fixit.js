// "Fix it": a list of checks, each with a status and, where possible, a one-press fix. The checks are injected so they can be
// tested; `list()` runs them all at once and never throws.
const HARDWARE = ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_vaapi'];
const MIN_FFMPEG_MAJOR = 4;

function createFixit({ checks = [], timeoutMs = 15000 } = {}) {
    async function runOne(c) {
        let timer;
        try {
            const r = await Promise.race([c.run(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('took too long')), timeoutMs); })]);
            return { id: c.id, title: c.title, status: 'unknown', message: '', ...r };
        } catch (err) {
            return { id: c.id, title: c.title, status: 'unknown', message: `Could not check: ${err.message}` };
        } finally { clearTimeout(timer); }
    }
    return { list: async () => Promise.all(checks.map(runOne)) };
}

// Pure builders. `info` = { found, version, source, encoders, caps, filters, platform, hint }
function ffmpegCheck(i) {
    const fix = i.platform === 'win32' ? { label: 'Download ffmpeg', action: '/api/video/ffmpeg/install' } : undefined;
    if (!i.found) return { id: 'ffmpeg', title: 'ffmpeg', status: 'fail', message: i.platform === 'win32' ? 'Not found. It is needed for MKV files and AC-3/DTS sound.' : (i.hint || 'Not found. Install it with your package manager.'), ...(fix ? { fix } : {}) };
    const major = parseInt(String(i.version || '').replace(/^n/i, ''), 10);
    if (Number.isFinite(major) && major < MIN_FFMPEG_MAJOR) return { id: 'ffmpeg', title: 'ffmpeg', status: 'warn', message: `ffmpeg ${i.version} is old; some files may not convert`, ...(fix ? { fix } : {}) };
    return { id: 'ffmpeg', title: 'ffmpeg', status: 'ok', message: `ffmpeg ${i.version} (${i.source})` };
}
function encoderCheck(i) {
    if (!i.found) return { id: 'h264-encoder', title: 'Video converter', status: 'unknown', message: 'Needs ffmpeg first' };
    const enc = i.encoders || [];
    const hw = enc.find(e => HARDWARE.includes(e));
    if (hw) return { id: 'h264-encoder', title: 'Video converter', status: 'ok', message: `Hardware encoder: ${hw}` };
    if (enc.length) return { id: 'h264-encoder', title: 'Video converter', status: 'warn', message: `Only software encoding (${enc[0]}): 4K files may stutter when converted` };
    return { id: 'h264-encoder', title: 'Video converter', status: 'fail', message: 'This ffmpeg cannot make H.264, so some files will not play' };
}
function decodeCheck(i) {
    const caps = i.caps;
    if (!caps) return { id: 'video-decode', title: 'Direct playback', status: 'unknown', message: 'Open the menu window once so it can report what it plays' };
    const ok = Object.keys(caps.video || {}).filter(k => caps.video[k]).map(k => k.toUpperCase());
    if (!(caps.video || {}).hevc) return { id: 'video-decode', title: 'Direct playback', status: 'warn', message: `Plays directly: ${ok.join(', ') || 'nothing'}. HEVC files are converted live (needs a good CPU or GPU encoder)` };
    return { id: 'video-decode', title: 'Direct playback', status: 'ok', message: `Plays directly: ${ok.join(', ')}` };
}
function hdrCheck(i) {
    if (!i.found) return { id: 'hdr', title: 'HDR movies', status: 'unknown', message: 'Needs ffmpeg first' };
    const f = i.filters || new Set();
    if (f.has && (f.has('libplacebo') || (f.has('zscale') && f.has('tonemap')))) return { id: 'hdr', title: 'HDR movies', status: 'ok', message: 'HDR is converted to normal colours when a file has to be converted' };
    return { id: 'hdr', title: 'HDR movies', status: 'warn', message: 'HDR movies may look washed out (this ffmpeg has no tone-mapping filters)' };
}

// ---- Network and keys checks (S11 slice 3). Inputs are plain data; no paths, keys, tokens or device secrets go in a message.
const NOT_SET_UP = 'Not set up yet. Open My devices to start.';
function netdCheck(i) {
    const base = { id: 'netd', title: 'Device network helper' };
    if (i.state === 'disabled') return { ...base, status: 'unknown', message: 'Turned off on this computer' };
    if (i.state === 'unavailable' || i.binaryMissing) return { ...base, status: 'fail', message: 'Device network helper missing; reinstall the app.' };
    if (i.locked) return { ...base, status: 'fail', message: "Open the Emulator Menu app to unlock this device's keys." };
    if (i.state === 'restarting') return { ...base, status: 'warn', message: 'The helper stopped and is starting again' };
    if (i.state === 'running') return { ...base, status: 'ok', message: `Running${i.version ? ` (version ${i.version})` : ''}` };
    return { ...base, status: i.hasIdentity ? 'ok' : 'unknown', message: i.hasIdentity ? 'Ready (starts when needed)' : NOT_SET_UP };
}
function secretsCheck(i) {
    const base = { id: 'secrets', title: 'Device keys storage' };
    if (!i.hasIdentity) return { ...base, status: 'unknown', message: NOT_SET_UP };
    if (i.modeOk === false) return { ...base, status: 'fail', message: "This device's key file can be read by other users on this computer.", fix: { label: 'Fix permissions', action: '/api/devices/fix-perms' } };
    if (i.wrapBackend && i.wrapBackend !== 'none' && i.wrapBackend !== 'basic_text') return { ...base, status: 'ok', message: `Device keys are protected by the system (${i.wrapBackend})` };
    return { ...base, status: 'warn', message: 'Device keys are stored unencrypted (mode 0600) because no keyring was found' };
}
function relayCheck(i) {
    const base = { id: 'relay', title: 'Away from home' };
    if (!i.hasIdentity) return { ...base, status: 'unknown', message: NOT_SET_UP };
    const addrs = (i.manualAddrs || 0);
    if (i.relays === 'off' || !i.relays) return { ...base, status: addrs ? 'ok' : 'warn', message: addrs ? 'Relays are off; using the addresses you entered (such as Tailscale)' : 'Relays are off and no extra address is set: devices connect only on the same network' };
    const viaRelay = (i.peers || []).filter(p => p.online && p.path === 'relay').length;
    const slow = (i.peers || []).some(p => p.online && p.path === 'relay' && p.rttMs > 1000);
    if (slow) return { ...base, status: 'warn', message: 'The relay is slow (over a second)' };
    return { ...base, status: 'ok', message: viaRelay ? 'Relay in use for some devices' : 'Relay on, not needed right now' };
}
function peersCheck(i) {
    const base = { id: 'peers', title: 'Other devices' };
    if (!i.hasIdentity) return { ...base, status: 'unknown', message: NOT_SET_UP };
    const on = (i.peers || []).filter(p => p.online);
    if (!on.length) return { ...base, status: 'unknown', message: 'No other device is on right now' };
    const text = on.map(p => `${p.name || 'Device'}: ${p.path === 'direct' ? 'direct' : p.path === 'relay' ? 'via relay' : 'connecting'}`).join(', ');
    if (i.sameLan && on.some(p => p.path === 'relay')) return { ...base, status: 'warn', message: `${text}. A device on this network is going through a relay, so it will be slower.` };
    return { ...base, status: 'ok', message: text };
}
function clockCheck(i) {
    const base = { id: 'clock', title: 'Clock' };
    if (!i.hasIdentity) return { ...base, status: 'unknown', message: NOT_SET_UP };
    if (i.refused) return { ...base, status: 'fail', message: 'Set the clock automatically: another device refused changes because this clock is far off.' };
    const sk = i.skewMs == null ? NaN : Number(i.skewMs);
    if (!Number.isFinite(sk)) return { ...base, status: 'unknown', message: 'No other device has been compared yet' };
    const mins = Math.round(Math.abs(sk) / 60000);
    if (Math.abs(sk) <= 60000) return { ...base, status: 'ok', message: 'The clock matches the other devices' };
    return { ...base, status: 'warn', message: `A clock is ${mins >= 120 ? Math.round(mins / 60) + ' h' : mins + ' min'} off; device sync still works but shows odd times` };
}
function keysCheck(i) {
    const base = { id: 'keys', title: 'Switch keys' };
    const k = i.status || {};
    const fix = { label: 'Add keys', action: 'open:keys' };
    const p = k.prodKeys || {};
    if (!p.present) return { ...base, status: 'fail', message: 'No keys yet. Switch games will not start without them.', fix };
    if (p.check && !p.check.ok) return { ...base, status: 'fail', message: 'The keys file is missing some entries.', fix };
    if (p.where === 'home-switch' || (p.check && p.check.strictFormat === false)) return { ...base, status: 'warn', message: p.where === 'home-switch' ? 'Keys are only in the shared Switch folder, not in the emulator' : 'The keys file has odd lines but is usable' };
    return { ...base, status: 'ok', message: 'Keys are in place' };
}
function firmwareCheck(i) {
    const base = { id: 'firmware', title: 'Switch firmware' };
    const f = (i.status || {}).firmware || {};
    if (!f.present) return { ...base, status: 'fail', message: 'No firmware yet. Some Switch games will not start.', fix: { label: 'Install firmware', action: 'open:keys' } };
    if (!f.version) return { ...base, status: 'warn', message: 'Firmware is installed; its version is not known yet' };
    return { ...base, status: 'ok', message: `Firmware ${f.version}` };
}

module.exports = { createFixit, ffmpegCheck, encoderCheck, decodeCheck, hdrCheck, netdCheck, secretsCheck, relayCheck, peersCheck, clockCheck, keysCheck, firmwareCheck };
