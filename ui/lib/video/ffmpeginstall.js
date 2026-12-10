// Windows only: downloads ffmpeg from the vendor when the owner presses the button (never bundled) and unpacks it into the
// menu's tools folder. Everywhere else the user installs it with a package manager.
const fs = require('fs');
const path = require('path');
const { findDownload, download, unzip } = require('../emulatorinstall');

function hasBoth(dir) {
    const stack = [{ d: dir, depth: 0 }];
    while (stack.length) {
        const { d, depth } = stack.pop();
        let names;
        try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
        const files = new Set(names.filter(e => e.isFile()).map(e => e.name.toLowerCase()));
        if (path.basename(d).toLowerCase() === 'bin' && files.has('ffmpeg.exe') && files.has('ffprobe.exe')) return true;
        if (depth < 3) for (const e of names) if (e.isDirectory()) stack.push({ d: path.join(d, e.name), depth: depth + 1 });
    }
    return false;
}

// Resolves 0 on success, 1 on failure (the reason is sent to onLine), like emulatorinstall.install
async function installFfmpeg({ tool, toolsDir, fetchImpl = globalThis.fetch, onLine = () => {}, platform = process.platform, override }) {
    if (platform !== 'win32') throw Object.assign(new Error((tool.linux && tool.linux.hint) || 'Install ffmpeg with your package manager'), { code: 'manual' });
    const tmp = path.join(path.dirname(toolsDir), '.ffmpeg-download.zip');
    const staging = `${toolsDir}.new`;
    try {
        fs.mkdirSync(path.dirname(toolsDir), { recursive: true });
        onLine('Looking for the latest ffmpeg…');
        const found = await findDownload({ sources: tool.windows && tool.windows.release, override, fetchImpl });
        onLine(`Downloading ${found.name}${found.version ? ` (${found.version})` : ''}…`);
        let shown = 0;
        await download(found.url, tmp, { fetchImpl, onProgress: (got, total) => {
            const now = Date.now(); if (now - shown < 400) return; shown = now;
            onLine(total ? `Downloading… ${Math.round(got / 1048576)} of ${Math.round(total / 1048576)} MB` : `Downloading… ${Math.round(got / 1048576)} MB`);
        } });
        onLine('Unpacking…');
        fs.rmSync(staging, { recursive: true, force: true });
        await unzip(tmp, staging);
        if (!hasBoth(staging)) throw new Error('the download did not contain ffmpeg.exe and ffprobe.exe');
        fs.rmSync(toolsDir, { recursive: true, force: true });
        fs.renameSync(staging, toolsDir);
        onLine('Installed');
        return 0;
    } catch (err) {
        onLine(`Failed: ${err.message}. You can still download ffmpeg yourself and press Locate in Settings, Movies.`);
        return 1;
    } finally {
        fs.rmSync(tmp, { force: true });
        fs.rmSync(staging, { recursive: true, force: true });
    }
}

module.exports = { installFfmpeg, hasBoth };
