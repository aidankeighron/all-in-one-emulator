// ffprobe -> a small normalised ProbeResult, cached per content key.
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const jsonstore = require('../jsonstore');
const { cacheDirFor } = require('./cache');

const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);
const SIDECAR = /\.(srt|ass|ssa|vtt)$/i;

function containerOf(formatName, streams) {
    const f = String(formatName || '');
    if (/mp4|mov/.test(f)) return 'mp4';
    if (/matroska|webm/.test(f)) {
        const codecs = streams.filter(s => s.codec_type === 'video' || s.codec_type === 'audio').map(s => s.codec_name);
        const webmOnly = codecs.length && codecs.every(c => ['vp8', 'vp9', 'av1', 'opus', 'vorbis'].includes(c));
        return webmOnly ? 'webm' : 'mkv';
    }
    if (/mpegts/.test(f)) return 'mpegts';
    if (/avi/.test(f)) return 'avi';
    return 'other';
}

function normalise(raw, contentKey) {
    const streams = raw.streams || [];
    const fmt = raw.format || {};
    const lang = s => (s.tags && (s.tags.language || s.tags.LANGUAGE)) || undefined;
    const title = s => (s.tags && (s.tags.title || s.tags.TITLE)) || undefined;
    const disp = (s, k) => !!(s.disposition && s.disposition[k]);
    const bits = s => {
        if (Number(s.bits_per_raw_sample) > 0) return Number(s.bits_per_raw_sample);
        const m = /(\d\d)(le|be)?$/.exec(s.pix_fmt || '');
        return m && /1[02]/.test(m[1]) ? Number(m[1]) : 8;
    };
    return {
        schemaVersion: 1, contentKey,
        container: containerOf(fmt.format_name, streams),
        formatName: fmt.format_name || '',
        durationSec: Number(fmt.duration) || Math.max(0, ...streams.map(s => Number(s.duration) || 0)),
        video: streams.filter(s => s.codec_type === 'video' && !disp(s, 'attached_pic')).map(s => ({
            index: s.index, codec: s.codec_name, profile: s.profile, pixFmt: s.pix_fmt, width: s.width, height: s.height,
            hdr: s.color_transfer === 'smpte2084' || s.color_transfer === 'arib-std-b67' || (s.side_data_list || []).some(d => /DOVI/i.test(d.side_data_type || '')),
            bitDepth: bits(s)
        })),
        audio: streams.filter(s => s.codec_type === 'audio').map(s => ({
            index: s.index, codec: s.codec_name, channels: s.channels || 2, language: lang(s), title: title(s), default: disp(s, 'default')
        })),
        subs: streams.filter(s => s.codec_type === 'subtitle').map(s => ({
            index: s.index, codec: s.codec_name, language: lang(s), title: title(s), forced: disp(s, 'forced'), text: TEXT_SUBS.has(s.codec_name)
        })),
        sidecarSubs: []
    };
}

function findSidecars(abs) {
    const dir = path.dirname(abs);
    const base = path.basename(abs, path.extname(abs));
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    const out = [];
    for (const n of names.sort()) {
        if (!SIDECAR.test(n)) continue;
        const stem = n.replace(SIDECAR, '');
        if (stem === base) out.push({ file: path.join(dir, n) });
        else if (stem.startsWith(`${base}.`)) {
            const language = stem.slice(base.length + 1);
            if (/^[A-Za-z]{2,3}(-[A-Za-z]+)?$/.test(language)) out.push({ file: path.join(dir, n), language });
        }
    }
    return out;
}

function createProber({ ffmpeg, cacheBase, execFileImpl = childProcess.execFile }) {
    async function probe(abs, contentKey, { force = false } = {}) {
        const file = path.join(cacheDirFor(cacheBase, contentKey), 'probe.json');
        if (!force) {
            const { value, newer } = jsonstore.readVersioned(file, 1);
            if (value && !newer && value.schemaVersion === 1) { value.sidecarSubs = findSidecars(abs); return value; }
        }
        const f = await ffmpeg.find();
        if (!f) throw Object.assign(new Error('ffmpeg not found'), { code: 'no_ffmpeg' });
        const raw = await new Promise((resolve, reject) => {
            execFileImpl(f.ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', abs],
                { timeout: 30000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
                    if (err) return reject(Object.assign(new Error(`ffprobe failed: ${err.message}`), { code: 'probe_failed' }));
                    try { resolve(JSON.parse(stdout)); } catch { reject(Object.assign(new Error('ffprobe gave no JSON'), { code: 'probe_failed' })); }
                });
        });
        const result = normalise(raw, contentKey);
        result.sidecarSubs = findSidecars(abs);
        try { jsonstore.writeJsonAtomic(file, result); } catch { /* cache is optional */ }
        return result;
    }
    return { probe };
}

module.exports = { createProber, normalise, findSidecars };
