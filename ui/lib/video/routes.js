// HTTP routes for playback: /api/video/* and /api/media/:id/{play,file,stream,stream-start,subs,playback-error}.
// All of them run under the server's allowed(req) check; this module only answers the routes it knows.
const path = require('path');
const jsonstore = require('../jsonstore');
const { cacheDirFor } = require('./cache');
const { planPlayback, MODES } = require('./plan');

const MIME = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime' };

function createVideoRoutes({ resolve, ffmpeg, prober, streamer, subs, jobs, cacheBase, serveFile, sendJson, readJson, log = () => {} }) {
    let caps = null;

    const planFile = key => path.join(cacheDirFor(cacheBase, key), 'plan.json');
    const readDowngrade = key => { const { value } = jsonstore.readVersioned(planFile(key), 1); return value && MODES.includes(value.downgrade) ? value.downgrade : null; };
    const writeDowngrade = (key, downgrade) => { try { jsonstore.writeJsonAtomic(planFile(key), { schemaVersion: 1, downgrade }); } catch (e) { log('plan.json', e.message); } };

    async function buildPlan(id, rec, q) {
        let probe = null;
        try { probe = await prober.probe(rec.abs, rec.contentKey); } catch (e) { if (e.code !== 'no_ffmpeg' && e.code !== 'probe_failed') throw e; }
        const prefs = {
            ext: path.extname(rec.abs), downgrade: readDowngrade(rec.contentKey),
            audioIndex: q.audio != null && q.audio !== '' ? Number(q.audio) : undefined,
            subtitle: q.sub != null && q.sub !== '' ? Number(q.sub) : null,
            burnIn: q.burn === '1', encoders: await ffmpeg.encoders(), filters: [...await ffmpeg.filters()]
        };
        const plan = planPlayback(probe, caps, prefs);
        const qs = [];
        if (plan.audioIndex >= 0 && q.audio) qs.push(`audio=${plan.audioIndex}`);
        if (q.sub) qs.push(`sub=${q.sub}`);
        if (q.burn === '1') qs.push('burn=1');
        const tail = qs.length ? `&${qs.join('&')}` : '';
        plan.url = plan.mode === 'direct' ? `/api/media/${id}/file` : plan.mode === 'unavailable' ? '' : `/api/media/${id}/stream?start=`; // renderer appends the start it got from stream-start
        plan.streamTail = tail;
        plan.startUrl = `/api/media/${id}/stream-start`;
        plan.subtitleTracks = plan.subtitleTracks.map(t => ({ ...t, url: t.url ? `/api/media/${id}/${t.url}` : '' }));
        return { plan, probe };
    }

    async function handle(route, url, req, res) {
        const p = url.pathname;
        const q = Object.fromEntries(url.searchParams);
        if (route === 'POST /api/video/caps') {
            const b = await readJson(req);
            if (b && b.caps && typeof b.caps === 'object') caps = { video: b.caps.video || {}, audio: { ...(b.caps.audio || {}), ac3: false, eac3: false, dts: false, truehd: false }, containers: { mp4: true, webm: false, mkv: false, ...(b.caps.containers || {}) } };
            return sendJson(res, 200, { ok: true }), true;
        }
        if (route === 'GET /api/video/status') {
            const f = await ffmpeg.find();
            return sendJson(res, 200, { ffmpeg: { found: !!f, version: f && f.version, source: f && f.source, path: f && f.ffmpeg }, encoders: f ? await ffmpeg.encoders() : [], capsReported: !!caps }), true;
        }
        if (route === 'GET /api/video/jobs') return sendJson(res, 200, { jobs: jobs.list() }), true;

        const m = /^\/api\/media\/(\w+)\/(play|file|stream-start|stream|playback-error|subs\/(\d+)\.vtt)$/.exec(p);
        if (!m) return false;
        const [, id, what, subN] = m;
        const rec = await resolve(id);
        if (!rec) return sendJson(res, 404, { error: 'not_found' }), true;
        const noFfmpeg = () => sendJson(res, 503, { error: 'no_ffmpeg', message: 'ffmpeg is needed for this (Settings -> Movies)' });

        if (what === 'file') { serveFile(req, res, rec.abs, MIME[path.extname(rec.abs).toLowerCase()] || 'application/octet-stream'); return true; }
        if (what === 'play') {
            if (req.method !== 'GET') return false;
            return sendJson(res, 200, (await buildPlan(id, rec, q)).plan), true;
        }
        if (what === 'playback-error') {
            if (req.method !== 'POST') return false;
            const b = await readJson(req);
            const from = MODES.indexOf(b && b.mode);
            const next = from < 0 ? 'remux' : MODES[Math.min(from + 1, MODES.length - 1)];
            writeDowngrade(rec.contentKey, next);
            return sendJson(res, 200, (await buildPlan(id, rec, q)).plan), true;
        }
        if (what === 'stream-start' || what === 'stream') {
            if (!(await ffmpeg.find())) return noFfmpeg(), true;
            const { plan, probe } = await buildPlan(id, rec, q);
            if (!probe || (plan.mode !== 'remux' && plan.mode !== 'transcode')) return sendJson(res, 409, { error: 'not_streamable', message: plan.reason }), true;
            const startSec = Math.max(0, Number(q.start) || 0);
            if (what === 'stream-start') return sendJson(res, 200, { startSec: await streamer.startFor({ abs: rec.abs, probe, plan, startSec }) }), true;
            await streamer.serve(req, res, { key: rec.contentKey, abs: rec.abs, probe, plan, startSec });
            return true;
        }
        // subs/<n>.vtt
        if (!(await ffmpeg.find())) return noFfmpeg(), true;
        let probe;
        try { probe = await prober.probe(rec.abs, rec.contentKey); } catch { return sendJson(res, 404, { error: 'no_subtitles' }), true; }
        const text = await subs.vttFor({ abs: rec.abs, probe, contentKey: rec.contentKey, n: Number(subN) });
        if (text == null) return sendJson(res, 404, { error: 'no_subtitles' }), true;
        res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(subs.shiftVtt(text, Number(q.shift) || 0));
        return true;
    }

    // Queue a probe, then subtitle extraction, for records that have none yet (called by the media scan)
    function enqueueFor(records) {
        for (const rec of records) {
            if (!rec || !rec.contentKey) continue;
            jobs.add({ kind: 'probe', contentKey: rec.contentKey, run: async () => {
                if (!(await ffmpeg.find())) return;
                const probe = await prober.probe(rec.abs, rec.contentKey);
                const n = probe.subs.filter(s => s.text).length + (probe.sidecarSubs || []).length;
                for (let i = 0; i < n; i++) await subs.vttFor({ abs: rec.abs, probe, contentKey: rec.contentKey, n: i });
            } });
        }
    }

    return { handle, enqueueFor, getCaps: () => caps };
}

module.exports = { createVideoRoutes, MIME };
