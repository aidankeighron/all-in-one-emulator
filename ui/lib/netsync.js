'use strict';

// Glue between this menu's library and the device network (S6):
//  - tells netd which files it may serve (only items whose full sha256 is known; the others are queued for hashing)
//  - sends my marks / last played / watch positions to my other devices, and applies theirs without echoing them back
// netd owns the network. Nothing here is sent anywhere except to netd on this computer.

const path = require('path');

function createNetSync({ devices, items, itemState, fullHashes, getPaths, debounceMs = 1500, log = console.log }) {
    let timer = null;
    let applying = false;

    const abs = (rec, paths) => path.join(rec.root === 'media' ? paths.mediaDir : paths.romsDir, ...rec.path.split('/'));

    function serveItems() {
        const paths = getPaths();
        const out = [], missing = [];
        for (const rec of items.list()) {
            if (rec.missingSince || !rec.contentKey) continue;
            if (rec.root === 'games' ? !paths.romsDir : !paths.mediaDir) continue;
            const file = abs(rec, paths);
            if (!rec.sha256) { missing.push({ root: rec.root, path: rec.path, abs: file }); continue; }
            const base = path.basename(rec.path);
            const it = { itemId: rec.id, contentKey: rec.contentKey, sha256: rec.sha256, size: rec.size, absPath: file,
                kind: rec.kind, categoryId: rec.categoryId, title: rec.title };
            if (rec.root === 'games') it.game = { emulator: (rec.game && rec.game.emulator) || '', console: (rec.game && rec.game.console) || rec.categoryId, fileName: base };
            else it.media = { ...pickMedia(rec.media), fileName: base };
            out.push(it);
        }
        return { out, missing };
    }
    function pickMedia(m) {
        const o = {};
        if (!m) return o;
        if (m.show) o.show = String(m.show);
        if (Number.isInteger(m.season)) o.season = m.season;
        if (Number.isInteger(m.episode)) o.episode = m.episode;
        if (Number.isInteger(m.year)) o.year = m.year;
        return o;
    }

    /** Register roots and the hashed items with netd; queue full hashes for the rest. */
    async function syncServe() {
        const paths = getPaths();
        const roots = [paths.romsDir, paths.mediaDir].filter(Boolean);
        await devices.pathsSet(roots);
        const { out, missing } = serveItems();
        for (const j of missing) fullHashes.enqueue(j);
        await devices.serveSet(out);
        return { served: out.length, hashing: missing.length };
    }
    function scheduleServe() {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { timer = null; syncServe().catch(e => log(`[NETSYNC] ${e.message}`)); }, debounceMs);
        if (timer.unref) timer.unref();
    }

    /** itemState onChange -> state.push */
    function onLocalChange(c) {
        if (applying) return;
        let contentKey = c.contentKey;
        if (!contentKey && c.itemId) { const rec = items.get(c.itemId); contentKey = rec && rec.contentKey; }
        if (!contentKey) return;
        devices.statePush([{ contentKey, field: c.field, value: c.value }]).catch(() => { /* netd not running: nothing to share with */ });
    }

    /** netd `state.apply` ({ ops }) and the catch-up list from `state.all` */
    function applyOps(ops) {
        applying = true;
        let n = 0;
        try {
            const byKey = new Map();
            for (const rec of items.list()) if (rec.contentKey) byKey.set(rec.contentKey, rec);
            for (const op of ops || []) {
                if (op.field === 'watch') { if (itemState.applyWatch(op.contentKey, op.value)) n++; continue; }
                const rec = byKey.get(op.contentKey);
                if (!rec) continue;
                if (op.field === 'mark' && itemState.applyMark(rec, op.value)) n++;
                else if (op.field === 'lastPlayedAt' && Number.isFinite(op.value) && itemState.applyLastPlayed(rec, op.value)) n++;
            }
        } finally { applying = false; }
        return n;
    }
    async function catchUp() { return applyOps(await devices.stateAll()); }

    function onEvent(name, data) {
        if (name === 'state.apply' && data) applyOps(data.ops);
        else if (name === 'netd.state' || name === 'peers.changed') { /* handled by the server */ }
    }

    return { syncServe, scheduleServe, onLocalChange, applyOps, catchUp, onEvent, serveItems };
}

module.exports = { createNetSync };
