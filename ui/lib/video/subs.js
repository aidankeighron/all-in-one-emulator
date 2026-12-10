// Text subtitles -> WebVTT files cached per content key. ASS/SSA styling is lost.
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { cacheDirFor } = require('./cache');

// Adds `sec` (may be negative) to every cue time. Cues that end before 0 are dropped; starts are clamped at 0.
function shiftVtt(text, sec) {
    const shift = Number(sec) || 0;
    if (!shift) return text;
    const stamp = /(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})/;
    const parse = s => { const m = stamp.exec(s); return ((+(m[1] || 0)) * 3600) + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000; };
    const fmt = t => {
        const ms = Math.round(t * 1000);
        const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60, r = ms % 1000;
        const p = (n, w = 2) => String(n).padStart(w, '0');
        return `${p(h)}:${p(m)}:${p(s)}.${p(r, 3)}`;
    };
    const blocks = String(text).replace(/\r\n/g, '\n').split(/\n{2,}/);
    const out = [];
    for (const b of blocks) {
        const lines = b.split('\n');
        const ti = lines.findIndex(l => l.includes('-->'));
        if (ti < 0) { if (b.trim()) out.push(b); continue; }
        const [a, rest] = lines[ti].split('-->');
        const settings = /^\s*\S+(.*)$/.exec(rest)[1];
        const start = parse(a) + shift;
        const end = parse(rest.trim().split(/\s+/)[0]) + shift;
        if (end <= 0) continue;
        lines[ti] = `${fmt(Math.max(0, start))} --> ${fmt(end)}${settings}`;
        out.push(lines.join('\n'));
    }
    return `${out.join('\n\n')}\n`;
}

function createSubs({ ffmpeg, cacheBase, execFileImpl = childProcess.execFile }) {
    const run = (bin, args) => new Promise(resolve => execFileImpl(bin, args, { timeout: 120000, windowsHide: true }, err => resolve(!err)));

    // Track n in the plan's order: embedded text subs first, then sidecar files
    function sourceFor(probe, n) {
        const text = probe.subs.filter(s => s.text);
        if (n < text.length) return { input: null, index: text[n].index };
        const side = (probe.sidecarSubs || [])[n - text.length];
        return side ? { input: side.file, index: 0 } : null;
    }

    async function vttFor({ abs, probe, contentKey, n }) {
        const src = sourceFor(probe, n);
        if (!src) return null;
        const out = path.join(cacheDirFor(cacheBase, contentKey), `sub-${n}.vtt`);
        if (fs.existsSync(out)) return fs.readFileSync(out, 'utf8');
        const f = await ffmpeg.find();
        if (!f) throw Object.assign(new Error('ffmpeg not found'), { code: 'no_ffmpeg' });
        fs.mkdirSync(path.dirname(out), { recursive: true });
        const input = src.input || abs;
        const base = ['-hide_banner', '-loglevel', 'error', '-y'];
        const args = (extra = []) => [...base, ...extra, '-i', input, '-map', `0:${src.index}`, '-f', 'webvtt', out];
        let ok = await run(f.ffmpeg, args());
        if (!ok && src.input) ok = await run(f.ffmpeg, args(['-sub_charenc', 'CP1252']));
        if (!ok || !fs.existsSync(out)) return null;
        return fs.readFileSync(out, 'utf8');
    }

    return { vttFor, shiftVtt, sourceFor };
}

module.exports = { createSubs, shiftVtt };
