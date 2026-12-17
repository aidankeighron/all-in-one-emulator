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

    /** itemState onChange -> state.push. If netd is not running the change stays "pending" in itemState and is sent by catchUp(). */
    function onLocalChange(c) {
        if (applying) return;
        let contentKey = c.contentKey;
        if (!contentKey && c.itemId) { const rec = items.get(c.itemId); contentKey = rec && rec.contentKey; }
        if (!contentKey) return;
        devices.statePush([{ contentKey, field: c.field, value: c.value }]).then(() => { if (c.pkey) itemState.clearPending(c.pkey, c.seq); }).catch(() => { /* netd not running: stays pending */ });
    }

    const wallOf = hlc => { const n = parseInt(String(hlc || '').split('.')[0], 10); return Number.isFinite(n) ? n : 0; };

    /** netd `state.apply` ({ ops }) and the catch-up list from `state.all` */
    function applyOps(ops) {
        applying = true;
        let n = 0;
        try {
            const byKey = new Map();
            for (const rec of items.list()) if (rec.contentKey) byKey.set(rec.contentKey, rec);
            for (const op of ops || []) {
                const at = wallOf(op.hlc);
                if (op.field === 'watch') { if (itemState.applyWatch(op.contentKey, op.value, at)) n++; continue; }
                const rec = byKey.get(op.contentKey);
                if (!rec) continue;
                if (op.field === 'mark' && itemState.applyMark(rec, op.value, at)) n++;
                else if (op.field === 'lastPlayedAt' && Number.isFinite(op.value) && itemState.applyLastPlayed(rec, op.value)) n++;
            }
        } finally { applying = false; }
        return n;
    }

    const keyOf = c => {
        if (c.contentKey) return c.contentKey;
        const rec = items.get(c.itemId);
        return rec && rec.contentKey;
    };
    async function pushAll(list) {
        for (let i = 0; i < list.length; i += 500) {
            const part = list.slice(i, i + 500);
            await devices.statePush(part.map(c => ({ contentKey: c.ck, field: c.field, value: c.value })));
            for (const c of part) if (c.key) itemState.clearPending(c.key, c.seq);
        }
    }

    /**
     * netd is (back) up: first send what was changed here while it was not running, and what this device set before
     * state sync existed (only where no other device has a newer value), then take over the other devices' values.
     * A value of mine that is newer than theirs, or not sent yet, is never overwritten.
     */
    async function catchUp() {
        const remote = await devices.stateAll();
        const send = [];
        for (const c of itemState.pendingChanges()) {
            const ck = keyOf(c);
            if (ck) send.push({ ...c, ck });
        }
        if (!itemState.isNetSeeded()) {
            const theirs = new Map((remote || []).map(o => [`${o.field}\u0000${o.contentKey}`, wallOf(o.hlc)]));
            const queued = new Set(send.map(c => `${c.field}\u0000${c.ck}`));
            for (const c of itemState.allChanges()) {
                const ck = keyOf(c);
                if (!ck || queued.has(`${c.field}\u0000${ck}`)) continue;
                const t = theirs.get(`${c.field}\u0000${ck}`);
                if (t === undefined || (c.at > 0 && c.at > t)) send.push({ ...c, ck });
            }
        }
        await pushAll(send);
        if (!itemState.isNetSeeded()) itemState.setNetSeeded();
        return applyOps(send.length ? await devices.stateAll() : remote);
    }

    function onEvent(name, data) {
        if (name === 'state.apply' && data) applyOps(data.ops);
        else if (name === 'netd.state' || name === 'peers.changed') { /* handled by the server */ }
    }

    return { syncServe, scheduleServe, onLocalChange, applyOps, catchUp, onEvent, serveItems };
}

module.exports = { createNetSync };
