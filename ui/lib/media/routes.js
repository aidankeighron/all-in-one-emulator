// Movies and shows: tiles for the grid, watch state, show views. Playback itself is in lib/video/routes.js.
const { groupShows, nextEpisode, unwatchedCount, showIdOf } = require('./series');
const { isDone, resumeFrom } = require('./watch');

const RESERVED = new Set(['items', 'show', 'art', 'tmdb', 'watched']);

function createMedia({ items, itemState, tmdb = null, config = null, onPlaying = () => {}, sendJson, readJson, log = () => {} }) {
    const mediaRecords = () => items.list().filter(r => r.root === 'media');
    const watchOf = key => itemState.getWatch(key);

    function shows() { return groupShows(mediaRecords().filter(r => r.kind === 'episode'), watchOf); }
    // TMDB match keys: "movie:<Movies folder name>" and "tv:<show folder name>"
    const folderName = rec => String((rec.media && rec.media.folder) || '').split('/').slice(1).join('/');
    function matchKeyOf(id) {
        const rec = items.get(id);
        if (rec && rec.root === 'media' && rec.kind === 'movie') return `movie:${folderName(rec)}`;
        const show = shows().find(x => x.id === id);
        return show ? `tv:${show.title}` : null;
    }
    const artUrl = id => { const k = tmdb && matchKeyOf(id); return k && tmdb.posterFor(k) ? `/api/media/art/${id}` : null; };
    const episodeNamesFor = title => {
        const meta = tmdb && tmdb.metaFor(`tv:${title}`);
        const out = {};
        for (const se of (meta && meta.seasons) || []) for (const e of se.episodes) out[`${se.season}:${e.episode}`] = e.name;
        return out;
    };
    // what fetchAll and the fix-match list work on
    function entries() {
        const out = [];
        const seen = new Set();
        for (const r of mediaRecords()) {
            if (r.kind !== 'movie') continue;
            const folder = folderName(r);
            if (seen.has(folder)) continue;
            seen.add(folder);
            out.push({ matchKey: `movie:${folder}`, type: 'movie', query: r.title, year: r.media && r.media.year, label: r.title + (r.media && r.media.year ? ` (${r.media.year})` : '') });
        }
        for (const s of shows()) out.push({ matchKey: `tv:${s.title}`, type: 'tv', query: s.title, seasons: s.seasons.map(se => se.season).filter(n => n > 0), label: s.title });
        return out;
    }
    const markOf = id => { const m = itemState.getMark({ id }); return { status: m, favorite: m === 'star', backlog: m === 'backlog' }; };

    // Tiles for GET /api/games (movies, and one tile per show)
    function tiles() {
        const out = [];
        for (const r of mediaRecords()) {
            if (r.kind !== 'movie') continue;
            const w = r.contentKey ? watchOf(r.contentKey) : null;
            const tile = { id: r.id, itemId: r.id, kind: 'movie', categoryId: 'movies', path: r.path, title: r.title, console: 'movies', installed: true, remote: false, art: artUrl(r.id), lastPlayed: 0, ...markOf(r.id) };
            if (w && w.positionSec > 0 && !w.watched && w.durationSec > 0) { tile.progress = Math.min(1, w.positionSec / w.durationSec); tile.resume = { updatedAt: w.updatedAt, itemId: r.id }; }
            if (w && w.watched) tile.watched = true;
            out.push(tile);
        }
        for (const s of shows()) {
            const next = nextEpisode(s);
            const touched = s.seasons.flatMap(se => se.episodes).filter(e => e.watch);
            const tile = { id: s.id, itemId: s.id, kind: 'show', categoryId: 'series', path: s.folder, title: s.title, console: 'series', installed: true, remote: false, art: artUrl(s.id), lastPlayed: 0, unwatched: unwatchedCount(s), nextItemId: next && next.itemId, ...markOf(s.id) };
            if (touched.length && next) tile.resume = { updatedAt: Math.max(...touched.map(e => e.watch.updatedAt || 0)), itemId: next.itemId };
            if (touched.length && next) {
                tile.resumeLabel = `S${next.season} · E${next.episode}`;
                const w = next.watch;
                if (w && w.positionSec > 0 && !w.watched && w.durationSec > 0) tile.progress = Math.min(1, w.positionSec / w.durationSec);
            }
            out.push(tile);
        }
        return out;
    }

    function showView(id) {
        const s = shows().find(x => x.id === id);
        if (!s) return null;
        const next = nextEpisode(s);
        const names = episodeNamesFor(s.title);
        return {
            show: { id: s.id, title: s.title, art: artUrl(s.id) },
            next: next ? next.itemId : null,
            seasons: s.seasons.map(se => ({
                season: se.season, label: se.label,
                episodes: se.episodes.map(e => ({
                    itemId: e.itemId, title: e.title, season: e.season, episode: e.episode, ...(e.episodeEnd ? { episodeEnd: e.episodeEnd } : {}),
                    name: (names[`${e.season}:${e.episode}`]) || undefined,
                    progress: e.watch && e.watch.durationSec ? Math.min(1, e.watch.positionSec / e.watch.durationSec) : 0,
                    watched: !!(e.watch && e.watch.watched)
                }))
            }))
        };
    }

    // The record behind a movie/episode id or a show id -> list of content keys to mark
    async function keysFor(itemIds) {
        const out = [];
        for (const id of itemIds) {
            const k = await items.ensureContentKey(id);
            if (k) out.push(k);
        }
        return out;
    }

    async function handle(route, url, req, res) {
        const p = url.pathname;
        if (!p.startsWith('/api/media/')) return false;
        if (route === 'GET /api/media/items') {
            const t = tiles();
            return sendJson(res, 200, { movies: t.filter(x => x.kind === 'movie'), shows: t.filter(x => x.kind === 'show') }), true;
        }
        let m = /^\/api\/media\/show\/(\w+)$/.exec(p);
        if (m && req.method === 'GET') {
            const v = showView(m[1]);
            return v ? sendJson(res, 200, v) : sendJson(res, 404, { error: 'not_found' }), true;
        }
        if (p.startsWith('/api/media/tmdb/') || p.startsWith('/api/media/art/')) return handleTmdb(route, url, req, res);
        if (route === 'POST /api/media/watched') {
            const b = await readJson(req);
            const ids = Array.isArray(b.itemIds) ? b.itemIds.filter(x => typeof x === 'string') : [];
            itemState.markWatched(await keysFor(ids), b.watched !== false);
            return sendJson(res, 200, { ok: true }), true;
        }
        m = /^\/api\/media\/(\w+)\/(watch|progress|start-over)$/.exec(p);
        if (m && !RESERVED.has(m[1])) {
            const rec = items.get(m[1]);
            if (!rec || rec.root !== 'media') return sendJson(res, 404, { error: 'not_found' }), true;
            const key = await items.ensureContentKey(rec.id);
            if (!key) return sendJson(res, 404, { error: 'not_found' }), true;
            const w = itemState.getWatch(key);
            if (m[2] === 'watch' && req.method === 'GET') {
                return sendJson(res, 200, { positionSec: w ? w.positionSec : 0, durationSec: w ? w.durationSec : 0, watched: !!(w && w.watched), updatedAt: w ? w.updatedAt : 0, resumeSec: resumeFrom(w) }), true;
            }
            if (m[2] === 'progress' && req.method === 'POST') {
                const b = await readJson(req);
                const pos = Math.max(0, Number(b.positionSec) || 0), dur = Math.max(0, Number(b.durationSec) || 0);
                // seconds really played: forward steps of a few seconds while playing (a jump to the end adds nothing)
                let played = w && w.playedSec !== undefined ? w.playedSec : (w && w.positionSec > 0 ? w.positionSec : 0);
                const delta = pos - (w ? w.positionSec : 0);
                if (b.playing && delta > 0 && delta <= 10) played += delta;
                let watched = !!(w && w.watched), doneBy = w && w.doneBy, doneAt = w && w.doneAt, autoHold = !!(w && w.autoHold);
                const total = dur || (w ? w.durationSec : 0);
                if (autoHold && total > 0 && pos < 0.5 * total) autoHold = false;       // a new pass: automatic marking is back
                if (!watched && !autoHold && (!config || config.getMediaPrefs().autoDone !== false) && isDone(pos, total, rec.kind === 'episode' ? 'episode' : 'movie', played)) {
                    watched = true; doneBy = 'auto'; doneAt = Date.now();
                }
                itemState.setWatch(key, { positionSec: pos, durationSec: total, watched, playedSec: played, doneAt, doneBy, autoHold });
                onPlaying(!!b.playing);
                return sendJson(res, 200, { watched }), true;
            }
            if (m[2] === 'start-over' && req.method === 'POST') {
                itemState.setWatch(key, { positionSec: 0, durationSec: w ? w.durationSec : 0, watched: !!(w && w.watched), playedSec: 0, doneAt: w && w.doneAt, doneBy: w && w.doneBy, autoHold: false });
                return sendJson(res, 200, { ok: true }), true;
            }
        }
        return false;
    }

    async function handleTmdb(route, url, req, res) {
        if (!tmdb) return sendJson(res, 404, { error: 'not_found' }), true;
        const q = Object.fromEntries(url.searchParams);
        let m = /^\/api\/media\/art\/(\w+)$/.exec(url.pathname);
        if (m && req.method === 'GET') {
            const k = matchKeyOf(m[1]);
            const file = k && tmdb.posterFor(k);
            if (!file) return sendJson(res, 404, { error: 'no_art' }), true;
            res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=86400' });
            require('fs').createReadStream(file).pipe(res);
            return true;
        }
        if (route === 'POST /api/media/tmdb/key') {
            const b = await readJson(req);
            const key = String(b.key || '').trim();
            if (!key) { config.setTmdbKey(''); return sendJson(res, 200, { ok: true, hasKey: false }), true; }
            const r = await tmdb.testKey(key);
            if (!r.ok) return sendJson(res, 400, { error: 'bad_key', message: r.message }), true;
            config.setTmdbKey(key);
            return sendJson(res, 200, { ok: true, hasKey: true }), true;
        }
        if (route === 'GET /api/media/tmdb/status') return sendJson(res, 200, { hasKey: tmdb.enabled(), progress: tmdb.status() }), true;
        if (route === 'POST /api/media/tmdb/fetch') {
            if (!tmdb.enabled()) return sendJson(res, 400, { error: 'no_key', message: 'Enter your TMDB key first' }), true;
            tmdb.fetchAll(entries()).catch(e => log('[TMDB]', tmdb.redact(e.message)));
            return sendJson(res, 202, { started: true }), true;
        }
        if (route === 'GET /api/media/tmdb/matches') {
            const stored = tmdb.readMatches().matches;
            return sendJson(res, 200, { entries: entries().map(e => ({ ...e, match: stored[e.matchKey] ? { ...stored[e.matchKey], title: (tmdb.metaFor(e.matchKey) || {}).title } : null })) }), true;
        }
        if (route === 'GET /api/media/tmdb/search') {
            try { return sendJson(res, 200, { results: await tmdb.search(q.type === 'tv' ? 'tv' : 'movie', q.query || '', Number(q.year) || undefined) }), true; }
            catch (e) { return sendJson(res, 502, { error: 'tmdb', message: tmdb.redact(e.message) }), true; }
        }
        if (route === 'POST /api/media/tmdb/match') {
            const b = await readJson(req);
            const e = entries().find(x => x.matchKey === b.matchKey);
            if (!e || !Number.isInteger(b.tmdbId)) return sendJson(res, 400, { error: 'invalid' }), true;
            tmdb.setManual(b.matchKey, e.type, b.tmdbId);
            try { await tmdb.details(e.type, b.tmdbId, { seasons: e.seasons || [], force: true }); } catch (err) { return sendJson(res, 502, { error: 'tmdb', message: tmdb.redact(err.message) }), true; }
            return sendJson(res, 200, { ok: true }), true;
        }
        if (route === 'POST /api/media/tmdb/refresh') {
            const b = await readJson(req);
            const e = entries().find(x => x.matchKey === b.matchKey);
            if (!e) return sendJson(res, 400, { error: 'invalid' }), true;
            try { await tmdb.refresh(b.matchKey, { seasons: e.seasons || [] }); } catch (err) { return sendJson(res, 502, { error: 'tmdb', message: tmdb.redact(err.message) }), true; }
            return sendJson(res, 200, { ok: true }), true;
        }
        return sendJson(res, 404, { error: 'not_found' }), true;
    }

    return { handle, tiles, showView, shows, showIdOf };
}

module.exports = { createMedia };
