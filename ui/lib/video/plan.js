// Pure: decides how to play a probed file. No ffmpeg, no disk. URLs are relative templates ("file", "stream") that the
// routes turn into real addresses.
const MODES = ['direct', 'remux', 'transcode'];
const AUDIO_NEVER_DIRECT = new Set(['ac3', 'eac3', 'dts', 'truehd']);
const SOFT = new Set(['libx264', 'libopenh264']);

function langName(code) {
    const names = { en: 'English', eng: 'English', fr: 'French', fre: 'French', fra: 'French', de: 'German', ger: 'German', deu: 'German', es: 'Spanish', spa: 'Spanish', it: 'Italian', ita: 'Italian', ja: 'Japanese', jpn: 'Japanese', pt: 'Portuguese', por: 'Portuguese', ru: 'Russian', rus: 'Russian', zh: 'Chinese', zho: 'Chinese', chi: 'Chinese', ko: 'Korean', kor: 'Korean' };
    return names[String(code || '').toLowerCase()] || code || '';
}

function label(track, i, kind) {
    const base = langName(track.language) || track.title || `Track ${i + 1}`;
    const extra = track.title && langName(track.language) ? ` - ${track.title}` : '';
    const ch = kind === 'audio' && track.channels ? ` (${track.codec.toUpperCase()} ${track.channels > 2 ? `${track.channels - 1}.1` : track.channels === 1 ? 'mono' : 'stereo'})` : '';
    const forced = track.forced ? ' (forced)' : '';
    return `${base}${extra}${ch}${forced}`;
}

function planPlayback(probe, caps, prefs = {}) {
    const p = prefs || {};
    const base = { schemaVersion: 1, url: 'file', audioIndex: -1, subtitleTracks: [], audioTracks: [], warnings: [], durationSec: 0, seekable: 'native' };
    if (!probe) {
        const ext = String(p.ext || '').toLowerCase().replace(/^\./, '');
        if (['mp4', 'm4v', 'webm'].includes(ext)) return { ...base, mode: 'direct', reason: 'Not checked (no ffmpeg)' };
        return { ...base, mode: 'unavailable', reason: 'ffmpeg is needed to check this file (Settings -> Movies)' };
    }
    const c = caps || { video: {}, audio: {}, containers: { mp4: true, webm: false, mkv: false } };
    const video = probe.video[0];
    const audioTracks = probe.audio.map((a, i) => ({ index: a.index, label: label(a, i, 'audio') }));
    const chosenAudio = probe.audio.find(a => a.index === p.audioIndex) || probe.audio.find(a => a.default) || probe.audio[0] || null;

    // Subtitle list: embedded text tracks then sidecars; image tracks are offered only as burn-in
    const subtitleTracks = [];
    let n = 0;
    for (const s of probe.subs) {
        if (s.text) subtitleTracks.push({ n: n++, label: label(s, n - 1, 'sub'), url: `subs/${n - 1}.vtt`, streamIndex: s.index });
    }
    for (const s of probe.sidecarSubs || []) {
        subtitleTracks.push({ n: n++, label: langName(s.language) || `Subtitles ${n}`, url: `subs/${n - 1}.vtt`, sidecar: true });
    }
    for (const s of probe.subs) {
        if (!s.text) subtitleTracks.push({ n: n++, label: `${label(s, n - 1, 'sub')} (burned in, slower)`, url: '', burnIn: true, streamIndex: s.index });
    }
    const chosenSub = p.subtitle == null ? null : subtitleTracks.find(t => t.n === p.subtitle) || null;
    const burn = !!(chosenSub && chosenSub.burnIn && p.burnIn !== false);

    let mode = 'direct';
    let reason = 'Plays as it is';
    const warnings = [];
    if (burn) { mode = 'transcode'; reason = 'Picture-based subtitles are burned in'; }
    else if (!video) { mode = 'direct'; reason = 'No picture stream found'; }
    else if (!(c.video || {})[video.codec] || (video.codec === 'h264' && (video.bitDepth || 8) >= 10)) {
        mode = 'transcode';
        reason = video.codec === 'h264' ? '10-bit H.264 is not supported by this player' : `${String(video.codec).toUpperCase()} video is not supported here`;
    } else if (!(c.containers || {})[probe.container] && probe.container !== 'mp4' || ['avi', 'mpegts', 'other'].includes(probe.container)) {
        mode = 'remux'; reason = `The ${probe.container.toUpperCase()} container is repackaged`;
    } else if (chosenAudio && (AUDIO_NEVER_DIRECT.has(chosenAudio.codec) || !(c.audio || {})[chosenAudio.codec])) {
        mode = 'remux'; reason = `${chosenAudio.codec.toUpperCase()} audio is converted to AAC`;
    }
    const want = MODES.indexOf(p.downgrade);
    if (want > MODES.indexOf(mode)) { mode = MODES[want]; reason = `${reason}. Switched to ${mode} after a playback error`; }

    const plan = { ...base, mode, reason, audioIndex: chosenAudio ? chosenAudio.index : -1, audioTracks, subtitleTracks, warnings, durationSec: probe.durationSec || 0 };
    if (burn) plan.burnIndex = chosenSub.streamIndex;
    if (mode !== 'direct') { plan.url = 'stream'; plan.seekable = 'restart'; }

    if (mode === 'transcode') {
        const encoders = p.encoders || [];
        if (!encoders.length) return { ...plan, mode: 'unavailable', url: '', seekable: 'native', reason: 'No H.264 encoder in this ffmpeg build' };
        plan.encoder = encoders[0];
        if (SOFT.has(plan.encoder) && video && video.width > 1920) warnings.push('Software encoding a 4K file may not keep up');
        if (video && video.hdr) {
            const f = new Set(p.filters || []);
            if (f.has('libplacebo')) plan.toneMap = 'libplacebo';
            else if (f.has('zscale') && f.has('tonemap')) plan.toneMap = 'zscale';
            else warnings.push('HDR: may look washed out');
        }
    } else if (video && video.hdr && mode === 'remux') {
        warnings.push('HDR: shown as the player decodes it');
    }
    return plan;
}

module.exports = { planPlayback, MODES };
