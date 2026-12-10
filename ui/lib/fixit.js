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

module.exports = { createFixit, ffmpegCheck, encoderCheck, decodeCheck, hdrCheck };
