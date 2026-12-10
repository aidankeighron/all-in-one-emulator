// Live remux / transcode of a movie to fragmented MP4 over HTTP. One ffmpeg per content key; it is killed when the
// client goes away, when a new stream for the same key starts, and when this process exits. Nothing changes resolution.
const childProcess = require('child_process');

const SOFTWARE = new Set(['libx264', 'libopenh264']);
const COPY_AUDIO = new Set(['aac', 'opus']);
const ZSCALE_CHAIN = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv';
const LIBPLACEBO = 'libplacebo=tonemapping=auto:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=yuv420p';

// Every live ffmpeg of every streamer, so one exit handler can kill them all
const everyLive = new Set();
let exitHooked = false;
function hookExit() {
    if (exitHooked) return;
    exitHooked = true;
    process.on('exit', () => { for (const entry of [...everyLive]) entry.kill(); });
}

// ffmpeg seeks 3/23 s early when a stream has B-frames (its "dts heuristic") and would land on the keyframe before the one
// startFor chose. Remux therefore seeks a little past that keyframe: the demuxer lands on it, stream copy keeps it (packets
// before -ss are kept with negative times), and -avoid_negative_ts make_zero puts it at 0. Audio starts PAD later (silent).
const REMUX_SEEK_PAD = 0.135;

const secs = n => String(Math.max(0, Math.round(Number(n || 0) * 1e6) / 1e6));

// The track to burn in: only a subtitle track that says burnIn and names its stream, and only when transcoding
function burnInTrack(plan) {
    if (!plan || plan.mode !== 'transcode') return null;
    return (plan.subtitleTracks || []).find(t => t && t.burnIn && Number.isInteger(t.streamIndex)) || null;
}

// Quality settings per encoder (no bitrate caps that would starve big files, no scaling)
function encoderArgs(encoder, video) {
    switch (encoder) {
    case 'libx264': return ['-preset', 'veryfast', '-crf', '20'];
    case 'libopenh264': {
        const px = (video && video.width && video.height) ? video.width * video.height : 1920 * 1080;
        return ['-rc_mode', 'quality', '-b:v', String(Math.max(1000000, Math.round(px * 4)))];
    }
    case 'h264_nvenc': return ['-preset', 'p4', '-rc', 'vbr', '-cq', '21', '-b:v', '0'];
    case 'h264_qsv': return ['-preset', 'veryfast', '-global_quality', '21'];
    case 'h264_amf': return ['-quality', 'speed', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '22', '-qp_b', '24'];
    case 'h264_vaapi': return ['-rc_mode', 'CQP', '-qp', '21'];
    default: return [];
    }
}

// Pure: ffmpeg arguments for one stream. startSec is used as given (for remux it must be a keyframe, see startFor).
function buildArgs({ abs, probe, plan, startSec = 0 }) {
    const video = (probe && probe.video && probe.video[0]) || null;
    if (!video) throw Object.assign(new Error('no video stream'), { code: 'no_video' });
    const audio = (probe.audio || []).find(a => a.index === plan.audioIndex) || null;
    const transcode = plan.mode === 'transcode';
    const encoder = transcode ? (plan.encoder || 'libx264') : null;
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error'];

    if (transcode && plan.toneMap === 'libplacebo') args.push('-init_hw_device', 'vulkan');
    if (encoder === 'h264_vaapi') args.push('-vaapi_device', '/dev/dri/renderD128');
    const seek = !transcode && Number(startSec) > 0 ? Number(startSec) + REMUX_SEEK_PAD : startSec;
    args.push('-ss', secs(seek), '-i', abs);

    if (transcode) {
        const chain = [];
        if (plan.toneMap === 'libplacebo') chain.push(LIBPLACEBO);
        else if (plan.toneMap === 'zscale') chain.push(ZSCALE_CHAIN);
        const tail = encoder === 'h264_vaapi' ? 'format=nv12,hwupload' : encoder === 'h264_qsv' ? 'format=nv12' : 'format=yuv420p';
        const burn = burnInTrack(plan);
        let graph;
        if (burn) {
            const base = chain.length ? `[0:${video.index}]${chain.join(',')}[base];[base]` : `[0:${video.index}]`;
            graph = `${base}[0:${burn.streamIndex}]overlay,${tail}[vout]`;
        } else {
            graph = `[0:${video.index}]${[...chain, tail].join(',')}[vout]`;
        }
        args.push('-filter_complex', graph, '-map', '[vout]', '-c:v', encoder, ...encoderArgs(encoder, video));
        if (encoder !== 'h264_vaapi' && encoder !== 'h264_qsv') args.push('-pix_fmt', 'yuv420p');
    } else {
        args.push('-map', `0:${video.index}`, '-c:v', 'copy');
    }

    if (audio) {
        args.push('-map', `0:${audio.index}`);
        if (COPY_AUDIO.has(audio.codec)) args.push('-c:a', 'copy');
        else if ((audio.channels || 2) >= 6) args.push('-c:a', 'aac', '-ac', '6', '-b:a', '384k');
        else args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k');
    }

    args.push('-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1', '-max_muxing_queue_size', '4096',
        '-avoid_negative_ts', 'make_zero',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1');
    return args;
}

function createStreamer({ ffmpeg, spawnImpl = childProcess.spawn, execFileImpl = childProcess.execFile, platform = process.platform, log = () => {} } = {}) {
    const win = platform === 'win32';
    const live = new Map(); // key -> entry

    async function bins() {
        const f = ffmpeg && await ffmpeg.find();
        if (!f) throw Object.assign(new Error('ffmpeg not found'), { code: 'no_ffmpeg' });
        return f;
    }

    const probeJson = (ffprobe, args) => new Promise((resolve, reject) => {
        execFileImpl(ffprobe, args, { timeout: 30000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
            if (err) return reject(Object.assign(new Error(`ffprobe failed: ${err.message}`), { code: 'probe_failed' }));
            try { resolve(JSON.parse(stdout)); } catch { reject(Object.assign(new Error('ffprobe gave no JSON'), { code: 'probe_failed' })); }
        });
    });

    // The real start of a stream asked to start at startSec: exact for transcode, the keyframe at or before it for remux
    async function startFor({ abs, probe, plan, startSec }) {
        let want = Math.max(0, Number(startSec) || 0);
        if (probe && probe.durationSec > 0) want = Math.min(want, probe.durationSec);
        if (!plan || plan.mode !== 'remux' || want === 0) return want;
        const video = probe && probe.video && probe.video[0];
        if (!video) return want;
        const { ffprobe } = await bins();
        const fmt = await probeJson(ffprobe, ['-v', 'error', '-show_entries', 'format=start_time', '-of', 'json', abs]);
        const origin = Number(fmt && fmt.format && fmt.format.start_time) || 0;
        // Packets only (no decoding): keyframes carry "K" in flags. Times are relative to the file start, like -ss.
        const keyframes = async from => {
            const interval = `${secs(origin + from)}%${secs(origin + want + 0.5)}`;
            const r = await probeJson(ffprobe, ['-v', 'error', '-select_streams', String(video.index), '-read_intervals', interval,
                '-show_entries', 'packet=pts_time,dts_time,flags', '-of', 'json', abs]);
            return (r.packets || []).filter(p => /K/.test(p.flags || ''))
                .map(p => Number(p.pts_time !== undefined && p.pts_time !== 'N/A' ? p.pts_time : p.dts_time) - origin)
                .filter(t => Number.isFinite(t) && t <= want + 1e-6);
        };
        let ks = await keyframes(Math.max(0, want - 20));
        if (!ks.length && want > 20) ks = await keyframes(0);
        if (!ks.length) return 0;
        return Math.max(0, Math.round(Math.max(...ks) * 1e6) / 1e6);
    }

    function makeEntry(key, child) {
        const entry = {
            key, child, pid: child.pid, startedAt: Date.now(), done: false, res: null,
            exited: null,
            kill() {
                if (entry.done || child.exitCode !== null || child.signalCode !== null) return;
                if (win) {
                    try {
                        const tk = spawnImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
                        if (tk && tk.on) tk.on('error', () => { try { child.kill(); } catch { /* gone */ } });
                    } catch { try { child.kill(); } catch { /* gone */ } }
                } else {
                    try { child.kill('SIGKILL'); } catch { /* gone */ }
                }
            }
        };
        entry.exited = new Promise(resolve => { entry.markDone = resolve; });
        return entry;
    }

    async function stop(key, waitMs = 2000) {
        const old = live.get(key);
        if (!old) return;
        old.kill();
        if (old.res && !old.res.destroyed) { try { old.res.destroy(); } catch { /* gone */ } }
        await Promise.race([old.exited, new Promise(r => setTimeout(r, waitMs).unref())]);
        if (live.get(key) === old) live.delete(key);
    }

    function killAll() { for (const entry of [...live.values()]) entry.kill(); }

    // Spawns ffmpeg and pipes fMP4 to res. Resolves when ffmpeg has ended (never rejects after spawning).
    // Throws { code: 'no_ffmpeg' } before writing anything when ffmpeg is missing.
    async function serve(req, res, { key, abs, probe, plan, startSec = 0 }) {
        const f = await bins();
        const args = buildArgs({ abs, probe, plan, startSec });
        await stop(key);
        if (res.destroyed || res.writableEnded) return;

        const child = spawnImpl(f.ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        const entry = makeEntry(key, child);
        entry.res = res;
        live.set(key, entry);
        everyLive.add(entry);
        hookExit();
        log(`[VIDEO] ${plan.mode} pid ${child.pid} from ${secs(startSec)}s: ${abs}`);

        let stderr = '';
        if (child.stderr) child.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });

        const finish = () => {
            if (entry.done) return;
            entry.done = true;
            everyLive.delete(entry);
            if (live.get(key) === entry) live.delete(key);
            entry.markDone();
        };

        const onGone = () => entry.kill();
        res.on('close', onGone);
        res.on('error', onGone);
        if (req) req.on('aborted', onGone);

        child.stdout.once('data', chunk => {
            child.stdout.pause();
            if (res.destroyed) return entry.kill();
            if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
            res.write(chunk);
            child.stdout.pipe(res);
        });

        return new Promise(resolve => {
            let settled = false;
            const end = (code, signal, err) => {
                if (settled) return;
                settled = true;
                finish();
                const failed = err || (code !== 0 && code !== null && !res.destroyed);
                if (failed) log(`[VIDEO] ffmpeg ${err ? err.message : `exit ${code}`}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`);
                if (!res.headersSent && !res.destroyed) {
                    if (failed) {
                        res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                        res.end(JSON.stringify({ error: 'stream_failed', message: stderr.trim().split('\n').slice(-3).join('\n') || (err && err.message) || '' }));
                    } else {
                        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
                        res.end();
                    }
                } else if (failed && !res.writableEnded) {
                    res.destroy();
                }
                resolve();
            };
            child.on('error', err => end(null, null, err));
            child.on('close', (code, signal) => end(code, signal, null));
        });
    }

    function active() {
        return [...live.values()].map(e => ({ key: e.key, pid: e.pid, startedAt: e.startedAt }));
    }

    return { startFor, serve, stop, killAll, active };
}

module.exports = { createStreamer, buildArgs };
