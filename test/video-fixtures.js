// Helpers for the video tests (not a test file). Clips are generated in a temp folder at run time; nothing is committed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function findFfmpeg() {
    try { execFileSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }); execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); return { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }; } catch { return null; }
}

// Returns the binaries, or skips the test with a clear message
function ffmpegOrSkip(t) {
    const f = findFfmpeg();
    if (!f) t.skip('ffmpeg not found: install ffmpeg to run video tests');
    return f;
}

function tmpDir(prefix = 'video') { return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`)); }

// Writes <dir>/clip.<ext> (and clip.srt when srt is true and the container takes it)
function makeClip(dir, { seconds = 2, video = 'libx264', audio = 'ac3', container = 'mkv', srt = true, name = 'clip', size = '320x240', gop = 25 } = {}) {
    const out = path.join(dir, `${name}.${container}`);
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=25`, '-f', 'lavfi', '-i', 'sine=frequency=440'];
    const withSubs = srt && container === 'mkv';
    if (withSubs) {
        const s = path.join(dir, `${name}.srt`);
        fs.writeFileSync(s, '1\n00:00:00,200 --> 00:00:01,200\nHello clip\n\n2\n00:00:01,300 --> 00:00:01,900\nSecond line\n');
        args.push('-i', s);
    }
    args.push('-t', String(seconds), '-map', '0:v', '-map', '1:a');
    if (withSubs) args.push('-map', '2:0');
    args.push('-c:v', video, '-g', String(gop), '-pix_fmt', 'yuv420p', '-c:a', audio);
    if (withSubs) args.push('-c:s', 'srt');
    args.push(out);
    execFileSync('ffmpeg', args);
    return out;
}

module.exports = { findFfmpeg, ffmpegOrSkip, tmpDir, makeClip };
