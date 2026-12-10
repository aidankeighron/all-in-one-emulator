// TMDB client: posters, episode names. Works only with the owner's own key (Settings -> Movies). Without a key nothing here
// makes a network call. The key is never logged: every message passes through redact().
const fs = require('fs');
const path = require('path');
const jsonstore = require('../jsonstore');
const { titleMatch } = require('../artwork');

const API = 'https://api.themoviedb.org/3';
const IMG = 'https://image.tmdb.org/t/p/w342';
const sleepReal = ms => new Promise(r => setTimeout(r, ms));

function createTmdb({ getKey, cacheDir, fetchImpl = (...a) => fetch(...a), isBusy = () => false, now = Date.now, sleep = sleepReal, minIntervalMs = 250, log = () => {} } = {}) {
    const posters = path.join(cacheDir, 'posters');
    const matchesFile = path.join(cacheDir, 'matches.json');
    let last = 0;
    let chain = Promise.resolve();
    let progress = null;

    const key = () => String(getKey() || '').trim();
    const enabled = () => !!key();
    function redact(text) {
        let t = String(text == null ? '' : text).replace(/api_key=[^&\s"']+/gi, 'api_key=***').replace(/Bearer\s+[\w.\-]+/gi, 'Bearer ***');
        const k = key();
        if (k) t = t.split(k).join('***');
        return t;
    }
    const safeLog = (...a) => log(...a.map(redact));

    // v3 keys are 32 hex characters and go in the query; anything longer is a v4 read token and goes in a header
    function request(urlPath, params = {}) {
        const k = key();
        const q = new URLSearchParams(params);
        const headers = { Accept: 'application/json' };
        if (/^[0-9a-f]{32}$/i.test(k)) q.set('api_key', k); else headers.Authorization = `Bearer ${k}`;
        return { url: `${API}${urlPath}?${q}`, headers };
    }

    // One request at a time, spaced out, waiting while a game runs; 429 backs off (Retry-After, else 1, 2, 4, 8 s)
    function limited(fn) {
        const run = chain.then(async () => {
            while (isBusy()) await sleep(2000);
            const wait = last + minIntervalMs - now();
            if (wait > 0) await sleep(wait);
            try { return await fn(); } finally { last = now(); }
        });
        chain = run.catch(() => {});
        return run;
    }
    async function getJson(urlPath, params) {
        if (!enabled()) return null;
        const { url, headers } = request(urlPath, params);
        for (let tries = 0; tries < 4; tries++) {
            const res = await limited(() => fetchImpl(url, { headers }));
            if (res.status === 429) {
                const ra = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
                await sleep((ra > 0 ? ra : 2 ** tries) * 1000);
                continue;
            }
            if (!res.ok) throw new Error(redact(`TMDB answered ${res.status} for ${urlPath}`));
            return res.json();
        }
        throw new Error('TMDB is busy (too many requests); try again later');
    }

    async function testKey(k) {
        const probe = createTmdb({ getKey: () => k, cacheDir, fetchImpl, now, sleep, minIntervalMs: 0, log });
        try { await probe.configuration(); return { ok: true, message: 'Key accepted' }; }
        catch (e) { return { ok: false, message: /401|403/.test(e.message) ? 'TMDB did not accept that key' : redact(e.message) }; }
    }
    const configuration = () => getJson('/configuration');

    async function search(type, query, year) {
        if (!enabled() || !query) return [];
        const p = { query, include_adult: 'false' };
        if (year && type === 'movie') p.year = String(year);
        const data = await getJson(`/search/${type === 'tv' ? 'tv' : 'movie'}`, p);
        return ((data && data.results) || []).slice(0, 10).map(r => ({
            tmdbId: r.id, type, title: r.title || r.name, year: Number(String(r.release_date || r.first_air_date || '').slice(0, 4)) || undefined,
            overview: r.overview, poster: r.poster_path
        }));
    }

    const readMatches = () => (jsonstore.readVersioned(matchesFile, 1).value || { schemaVersion: 1, matches: {} });
    const writeMatches = m => jsonstore.writeJsonAtomic(matchesFile, m);
    const metaFile = (type, id) => path.join(cacheDir, `${type}-${id}.json`);
    const readMeta = (type, id) => jsonstore.readVersioned(metaFile(type, id), 1).value;

    function pick(results, query, year) {
        let best = null;
        for (const r of results) {
            const score = titleMatch(r.title, query) + (year && r.year === year ? 0.25 : 0);
            if (!best || score > best.score) best = { r, score };
        }
        return best && best.score >= 0.5 ? best.r : null;
    }

    // Manual match first; else the best search hit (stored with manual: false). null when nothing fits or no key.
    async function matchFor(matchKey, { type, query, year }) {
        const m = readMatches();
        if (m.matches[matchKey]) return m.matches[matchKey];
        if (!enabled()) return null;
        const hit = pick(await search(type, query, year), query, year);
        if (!hit) return null;
        m.matches[matchKey] = { tmdbId: hit.tmdbId, type, manual: false };
        writeMatches(m);
        return m.matches[matchKey];
    }
    function setManual(matchKey, type, tmdbId) {
        const m = readMatches();
        m.matches[matchKey] = { tmdbId, type, manual: true };
        writeMatches(m);
        // drop the cached details so the next fetch uses the new match
        return m.matches[matchKey];
    }

    async function downloadPoster(type, id, posterPath) {
        if (!posterPath) return null;
        fs.mkdirSync(posters, { recursive: true });
        const file = path.join(posters, `${type}-${id}.jpg`);
        if (fs.existsSync(file)) return path.basename(file);
        const res = await limited(() => fetchImpl(`${IMG}${posterPath}`));
        if (!res.ok) return null;
        fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
        return path.basename(file);
    }

    // details + poster (+ episode names for the seasons in the library). Cached; never refetched unless refresh().
    async function details(type, id, { seasons = [], force = false } = {}) {
        if (!force) { const c = readMeta(type, id); if (c) return c; }
        if (!enabled()) return null;
        const d = await getJson(`/${type}/${id}`);
        if (!d) return null;
        const meta = { schemaVersion: 1, fetchedAt: now(), tmdbId: id, type, title: d.title || d.name, year: Number(String(d.release_date || d.first_air_date || '').slice(0, 4)) || undefined, overview: d.overview };
        meta.poster = (await downloadPoster(type, id, d.poster_path)) || undefined;
        if (type === 'tv') {
            meta.seasons = [];
            for (const n of seasons) {
                const s = await getJson(`/tv/${id}/season/${n}`);
                if (s && s.episodes) meta.seasons.push({ season: n, episodes: s.episodes.map(e => ({ episode: e.episode_number, name: e.name, runtimeMin: e.runtime || undefined })) });
            }
        }
        jsonstore.writeJsonAtomic(metaFile(type, id), meta);
        return meta;
    }

    async function refresh(matchKey, opts) {
        const m = readMatches().matches[matchKey];
        if (!m) return null;
        return details(m.type, m.tmdbId, { ...opts, force: true });
    }

    // Poster file for a movie/show match key, or null
    function posterFor(matchKey) {
        const m = readMatches().matches[matchKey];
        const meta = m && readMeta(m.type, m.tmdbId);
        const f = meta && meta.poster && path.join(posters, meta.poster);
        return f && fs.existsSync(f) ? f : null;
    }
    function metaFor(matchKey) { const m = readMatches().matches[matchKey]; return m ? readMeta(m.type, m.tmdbId) : null; }

    // entries: [{ matchKey, type, query, year, seasons }]
    async function fetchAll(entries) {
        if (!enabled()) return { total: 0, done: 0, failed: 0, skipped: true };
        progress = { total: entries.length, done: 0, failed: 0, running: true };
        for (const e of entries) {
            try {
                const m = await matchFor(e.matchKey, e);
                if (m) await details(m.type, m.tmdbId, { seasons: e.seasons || [] });
            } catch (err) { progress.failed++; safeLog('[TMDB]', err.message); }
            progress.done++;
        }
        progress.running = false;
        return progress;
    }

    return { enabled, configuration, testKey, search, matchFor, setManual, details, refresh, posterFor, metaFor, fetchAll, status: () => progress, redact, readMatches };
}

module.exports = { createTmdb };
