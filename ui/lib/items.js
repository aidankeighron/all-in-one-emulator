// Item store: one record per playable/watchable file, with an id that stays the same when the file is renamed or moved.
// Games only for now (S0); movies and episodes come with S2/S3. Records live in <configDir>/items/items.json.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const roms = require('./roms');
const jsonstore = require('./jsonstore');
const { quickKey } = require('./contenthash');

const DAY = 24 * 60 * 60 * 1000;
const KEEP_MISSING_MS = 30 * DAY;
const sha1 = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);

function createItemStore({ dir, manifest, getRomsDir, getMediaDir = null, scanMedia = require('./media/scan').scanMedia, hashCache, now = Date.now, log = console.log, keyConcurrency = 2 } = {}) {
    const file = path.join(dir, 'items.json');
    let items = {};
    let writable = true;
    let dirty = false;
    {
        const r = jsonstore.readVersioned(file, 1);
        if (r.value && r.value.items && typeof r.value.items === 'object') items = r.value.items;
        if (r.newer) { writable = false; log('[ITEMS] newer file, not writing'); }
    }

    // ----- background content keys (never awaited by refresh) -----
    const keyQueue = [];
    let keyRunning = 0;
    let idleWaiters = [];
    function pumpKeys() {
        while (keyRunning < keyConcurrency && keyQueue.length) {
            const job = keyQueue.shift();
            keyRunning++;
            quickKey(job.abs).then(key => {
                const rec = items[job.id];
                if (!rec || rec.path !== job.path || rec.size !== job.stat.size || rec.mtimeMs !== job.stat.mtimeMs) return;   // changed meanwhile
                rec.contentKey = key;
                if (hashCache) hashCache.put(rec.root, rec.path, job.stat, { contentKey: key });
                dirty = true;
            }).catch(() => { /* file vanished; the next refresh notices */ }).finally(() => {
                keyRunning--;
                if (keyQueue.length) pumpKeys();
                else if (!keyRunning) { flush(); const w = idleWaiters; idleWaiters = []; w.forEach(f => f()); }
            });
        }
    }
    function queueKey(rec, abs, stat) {
        if (keyQueue.some(j => j.id === rec.id)) return;
        keyQueue.push({ id: rec.id, path: rec.path, abs, stat });
    }

    function flush() {
        if (hashCache) hashCache.flush();
        if (!dirty || !writable) return;
        try {
            jsonstore.writeJsonAtomic(file, { schemaVersion: 1, updatedAt: now(), items });
            dirty = false;
        } catch (err) { log(`[ITEMS] could not write items.json: ${err.message}`); }
    }

    const abs = (romsDir, rel) => path.join(romsDir, ...rel.split('/'));

    // Matches scanned games to records. `scanned` is the output of roms.scanGames for `romsDir`.
    // `root` is 'games' (scanned = roms.scanGames output) or 'media' (scanned = media/scan.js output, rootDir = media folder).
    async function refreshFrom(scanned, romsDir = getRomsDir(), root = 'games') {
        const t = now();
        const isMedia = root === 'media';
        const byPath = new Map();
        for (const rec of Object.values(items)) if (rec.root === root) byPath.set(rec.path, rec);
        const seen = new Set();
        const result = new Map();   // path -> record
        const fresh = [];           // games with no record at their path

        for (const g of scanned) {
            let stat;
            try { stat = fs.statSync(abs(romsDir, g.path)); } catch { continue; }
            const rec = byPath.get(g.path);
            if (!rec) { fresh.push({ g, stat }); continue; }
            seen.add(rec.id);
            touch(rec, g, stat, t, rootDir(root));
            result.set(g.path, rec);
        }

        // Moves: a new path whose bytes match a record that vanished (same size and content key)
        const vanished = Object.values(items).filter(r => r.root === root && !seen.has(r.id) && r.contentKey);
        for (const { g, stat } of fresh) {
            let rec = null;
            const cached = hashCache && hashCache.get(root, g.path, stat);
            let key = cached && cached.contentKey;
            const candidates = vanished.filter(r => !seen.has(r.id) && r.size === stat.size);
            if (candidates.length) {
                if (!key) { try { key = await quickKey(abs(romsDir, g.path)); } catch { key = null; } }   // bounded: only when a same-size record vanished
                if (key) rec = candidates.find(r => r.contentKey === key) || null;
            }
            if (rec) {
                log(`[ITEMS] ${rec.path} moved to ${g.path}`);
                rec.path = g.path;
                rec.title = g.title;
                if (isMedia) { rec.kind = g.kind; rec.categoryId = g.categoryId; rec.media = g.media; }
                else { rec.categoryId = g.console; rec.game = { emulator: g.emulator, console: g.console }; }
                rec.missingSince = null;
                if (hashCache && key) hashCache.put(root, g.path, stat, { contentKey: key });
                seen.add(rec.id);
                touch(rec, g, stat, t, rootDir(root));
                dirty = true;
            } else {
                let id = isMedia ? sha1(`${g.categoryId}:${g.path}`) : g.id;
                const addedAt = t;
                if (items[id]) {
                    log(`[ITEMS] id ${id} is taken by ${items[id].path}; ${g.path} gets a new one`);
                    id = sha1(`${g.path}:${addedAt}`);
                }
                rec = isMedia ? {
                    id, kind: g.kind, categoryId: g.categoryId, root: 'media', path: g.path, title: g.title,
                    size: stat.size, mtimeMs: stat.mtimeMs, contentKey: key || null, sha256: null,
                    media: g.media, addedAt, lastSeenAt: t, missingSince: null
                } : {
                    id, kind: 'game', categoryId: g.console, root: 'games', path: g.path, title: g.title,
                    size: stat.size, mtimeMs: stat.mtimeMs, contentKey: key || null, sha256: null,
                    game: { emulator: g.emulator, console: g.console }, addedAt, lastSeenAt: t, missingSince: null
                };
                items[id] = rec;
                seen.add(id);
                dirty = true;
                touch(rec, g, stat, t, rootDir(root));
            }
            result.set(g.path, rec);
        }

        // Anything not seen is missing; dropped after 30 days
        for (const rec of Object.values(items)) {
            if (seen.has(rec.id) || rec.root !== root) continue;
            if (rec.missingSince == null) { rec.missingSince = t; dirty = true; }
            else if (t - rec.missingSince > KEEP_MISSING_MS) { delete items[rec.id]; dirty = true; }
        }

        if (keyQueue.length) pumpKeys();
        else if (dirty) flush();
        return result;
    }

    const rootDir = root => (root === 'media' ? getMediaDir() : getRomsDir());

    function touch(rec, g, stat, t, dirOfRoot = getRomsDir()) {
        if (rec.size !== stat.size || rec.mtimeMs !== stat.mtimeMs) { rec.size = stat.size; rec.mtimeMs = stat.mtimeMs; rec.contentKey = null; rec.sha256 = null; dirty = true; }
        if (rec.missingSince != null) { rec.missingSince = null; dirty = true; }
        rec.lastSeenAt = t;
        if (rec.title !== g.title) { rec.title = g.title; dirty = true; }
        const cached = hashCache && hashCache.get(rec.root, rec.path, stat);
        if (cached) {
            if (cached.contentKey && rec.contentKey !== cached.contentKey) { rec.contentKey = cached.contentKey; dirty = true; }
            if (cached.sha256 && rec.sha256 !== cached.sha256) { rec.sha256 = cached.sha256; dirty = true; }
        }
        if (!rec.contentKey) queueKey(rec, abs(dirOfRoot, rec.path), stat);
    }

    async function refreshMedia() {
        if (!getMediaDir) return;
        const dir = getMediaDir();
        await refreshFrom(scanMedia(dir), dir, 'media');
    }

    async function refresh() {
        const romsDir = getRomsDir();
        await refreshFrom(roms.scanGames(romsDir, manifest), romsDir);
        await refreshMedia();
        return list();
    }

    // The content key of an item, computed now when the background queue has not reached it yet. null when the file is gone.
    async function ensureContentKey(id) {
        const rec = items[id];
        if (!rec) return null;
        if (rec.contentKey) return rec.contentKey;
        const dir = rec.root === 'media' ? getMediaDir() : getRomsDir();
        const file = abs(dir, rec.path);
        let stat;
        try { stat = fs.statSync(file); } catch { return null; }
        let key;
        try { key = await quickKey(file); } catch { return null; }
        rec.contentKey = key;
        rec.size = stat.size; rec.mtimeMs = stat.mtimeMs;
        if (hashCache) hashCache.put(rec.root, rec.path, stat, { contentKey: key });
        dirty = true;
        flush();
        return key;
    }

    const list = ({ includeMissing = false } = {}) => Object.values(items).filter(r => includeMissing || r.missingSince == null);
    const get = id => items[id] || null;
    const byPath = (root, p) => Object.values(items).find(r => r.root === root && r.path === p) || null;
    function setPath(id, root, p) {
        const rec = items[id];
        if (!rec) return false;
        rec.root = root; rec.path = p; rec.missingSince = null; dirty = true;
        flush();
        return true;
    }
    // Resolves when background content keys have all been computed
    const settle = () => (keyQueue.length || keyRunning) ? new Promise(r => idleWaiters.push(r)) : Promise.resolve();

    return { refresh, refreshFrom, refreshMedia, ensureContentKey, list, get, byPath, setPath, flush, settle };
}

module.exports = { createItemStore, KEEP_MISSING_MS };
