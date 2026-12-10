// Finds ffmpeg and ffprobe, and tells what this build can do. Nothing here is bundled: a copy on the machine is used.
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { expandEnv } = require('../platform');

const WIN_KNOWN = ['%ProgramFiles%\\ffmpeg\\bin', '%ProgramFiles%\\FFmpeg\\bin', 'C:\\ffmpeg\\bin', '%LOCALAPPDATA%\\Microsoft\\WinGet\\Links', '%ProgramData%\\chocolatey\\bin', '%USERPROFILE%\\scoop\\shims'];
const LINUX_KNOWN = ['/usr/bin', '/usr/local/bin', '/snap/bin', '/opt/ffmpeg/bin'];
const ENCODERS = ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_vaapi', 'libx264', 'libopenh264'];

function createFfmpeg({ platform = process.platform, env = process.env, toolsDir = null, getOverrideDir = () => null, execFileImpl = childProcess.execFile, existsImpl = fs.existsSync, readdirImpl = fs.readdirSync } = {}) {
    const win = platform === 'win32';
    const exe = n => (win ? `${n}.exe` : n);
    const sep = win ? ';' : ':';
    const join = win ? path.win32.join : path.join;
    let found; // undefined = not looked yet, null = none
    let encoderCache = null;
    let filterCache = null;

    const run = (file, args, timeout) => new Promise(resolve => {
        try {
            execFileImpl(file, args, { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
        } catch (err) { resolve({ err, stdout: '', stderr: '' }); }
    });

    function subdirs(dir) {
        try { return readdirImpl(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => join(dir, d.name)); } catch { return []; }
    }

    function candidates() {
        const list = [];
        const add = (dir, source) => { if (dir) list.push({ dir, source }); };
        add(getOverrideDir(), 'config');
        if (toolsDir) {
            add(toolsDir, 'tools'); add(join(toolsDir, 'bin'), 'tools');
            for (const d1 of subdirs(toolsDir)) { add(join(d1, 'bin'), 'tools'); add(d1, 'tools'); for (const d2 of subdirs(d1)) add(join(d2, 'bin'), 'tools'); }
        }
        for (const d of String(env.PATH || env.Path || '').split(sep)) add(d.trim().replace(/^"|"$/g, ''), 'path');
        for (const d of win ? WIN_KNOWN.map(x => expandEnv(x, env)) : LINUX_KNOWN) add(d, 'known');
        return list;
    }

    async function find({ force = false } = {}) {
        if (force) { found = undefined; encoderCache = null; filterCache = null; }
        if (found !== undefined) return found;
        for (const { dir, source } of candidates()) {
            const ffmpeg = join(dir, exe('ffmpeg'));
            const ffprobe = join(dir, exe('ffprobe'));
            if (!existsImpl(ffmpeg) || !existsImpl(ffprobe)) continue;
            const r = await run(ffmpeg, ['-hide_banner', '-version'], 5000);
            const m = !r.err && /ffmpeg version (\S+)/.exec(r.stdout);
            if (m) { found = { ffmpeg, ffprobe, version: m[1], source }; return found; }
        }
        found = null;
        return null;
    }

    async function encoders() {
        if (encoderCache) return encoderCache;
        const f = await find();
        if (!f) return [];
        const listed = await run(f.ffmpeg, ['-hide_banner', '-encoders'], 10000);
        const names = new Set((listed.stdout.match(/^\s*V\S*\s+(\S+)/gm) || []).map(l => l.trim().split(/\s+/)[1]));
        const ok = [];
        for (const enc of ENCODERS) {
            if (!names.has(enc)) continue;
            if (enc === 'h264_amf' && !win) continue;
            if (enc === 'h264_vaapi' && win) continue;
            const args = ['-hide_banner', '-loglevel', 'error'];
            if (enc === 'h264_vaapi') args.push('-vaapi_device', '/dev/dri/renderD128');
            args.push('-f', 'lavfi', '-i', 'color=c=black:s=256x144:d=0.1');
            if (enc === 'h264_vaapi') args.push('-vf', 'format=nv12,hwupload');
            args.push('-frames:v', '1', '-c:v', enc, '-f', 'null', '-');
            const r = await run(f.ffmpeg, args, 10000);
            if (!r.err) ok.push(enc);
        }
        encoderCache = ok;
        return ok;
    }

    async function filters() {
        if (filterCache) return filterCache;
        const f = await find();
        if (!f) return new Set();
        const r = await run(f.ffmpeg, ['-hide_banner', '-filters'], 10000);
        const set = new Set();
        for (const line of r.stdout.split('\n')) { const m = /^\s*[A-Z.]{3}\s+(\S+)\s/.exec(line); if (m) set.add(m[1]); }
        filterCache = set;
        return set;
    }

    return { find, encoders, filters };
}

module.exports = { createFfmpeg, ENCODERS };
