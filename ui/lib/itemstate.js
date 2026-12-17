// Marks (star / backlog / none), last played and watch positions, keyed by item id (watch positions by content key).
// Lives in <configDir>/items/state.json. Marks and last played used to be mirrored into config.json (the old keys); the owner
// approved stopping that (S11 slice 3). Reads still merge the old keys, so what an older build wrote is not lost; a mark set
// here is flagged `set` so that clearing it is not undone by an old key that is still in config.json.
const jsonstore = require('./jsonstore');

const MARKS = ['none', 'star', 'backlog'];

function createItemState({ file, legacy, now = Date.now, log = console.log, onChange = null } = {}) {
    // onChange({ itemId|contentKey, field, value }) is called after a local change only (S6 sends it to my other devices);
    // the apply* methods below are for changes that arrive from them and never call it, so nothing echoes back.
    let changeHook = onChange;
    const changed = c => { if (changeHook) { try { changeHook(c); } catch (err) { log(`[ITEMS] change hook failed: ${err.message}`); } } };
    let state = { schemaVersion: 1, migratedFromConfigAt: null, items: {}, watch: {}, pending: {}, netSeededAt: null };
    let writable = true;
    {
        const r = jsonstore.readVersioned(file, 1);
        if (r.value) {
            state = { schemaVersion: 1, migratedFromConfigAt: r.value.migratedFromConfigAt || null, items: r.value.items || {}, watch: r.value.watch || {}, pending: r.value.pending || {}, netSeededAt: r.value.netSeededAt || null };
            if (r.newer) { writable = false; log('[ITEMS] newer file, not writing'); }
        }
    }
    const save = () => {
        if (!writable) return;
        try { jsonstore.writeJsonAtomic(file, state); } catch (err) { log(`[ITEMS] could not write state.json: ${err.message}`); }
    };
    // Local changes the other devices have not been sent yet (netd was not running, or the push failed): key -> sequence.
    // netsync clears a key once netd accepted it, and sends what is left when netd is back.
    let seq = 0;
    const markPending = key => { state.pending[key] = ++seq + Date.now() * 1000; return { pkey: key, seq: state.pending[key] }; };
    const entry = id => state.items[id] || (state.items[id] = { mark: 'none', lastPlayedAt: 0 });

    const legacyMark = item => {
        if (!legacy) return 'none';
        if (legacy.getFavorites().includes(item.path)) return 'star';
        return legacy.getBacklog().includes(item.path) ? 'backlog' : 'none';
    };

    return {
        getMark(item) {
            const e = state.items[item.id];
            if (e && MARKS.includes(e.mark) && (e.mark !== 'none' || e.set)) return e.mark;
            return legacyMark(item);
        },
        getLastPlayed(item) {
            const mine = (state.items[item.id] && state.items[item.id].lastPlayedAt) || 0;
            const old = legacy ? (legacy.getLastPlayed()[item.path] || 0) : 0;
            return Math.max(mine, old);
        },
        setMark(item, mark) {
            if (!MARKS.includes(mark)) return false;
            const e = entry(item.id);
            e.mark = mark; e.set = true; e.markAt = now();
            const p = markPending(`mark:${item.id}`);
            save();
            changed({ itemId: item.id, field: 'mark', value: mark, ...p });
            return true;
        },
        recordPlayed(item, t = now()) {
            entry(item.id).lastPlayedAt = Math.round(t);
            const p = markPending(`lastPlayedAt:${item.id}`);
            save();
            changed({ itemId: item.id, field: 'lastPlayedAt', value: Math.round(t), ...p });
            return true;
        },
        getWatch: contentKey => state.watch[contentKey] || null,
        setWatch(contentKey, { positionSec, durationSec, watched, playedSec, doneAt, doneBy, autoHold }) {
            if (!contentKey) return false;
            const e = { positionSec: positionSec || 0, durationSec: durationSec || 0, watched: !!watched, updatedAt: now() };
            if (playedSec !== undefined) e.playedSec = playedSec;
            if (doneAt) { e.doneAt = doneAt; e.doneBy = doneBy || 'auto'; }
            if (autoHold) e.autoHold = true;
            state.watch[contentKey] = e;
            const p = markPending(`watch:${contentKey}`);
            save();
            changed({ contentKey, field: 'watch', value: { positionSec: e.positionSec, durationSec: e.durationSec, watched: e.watched }, ...p });
            return true;
        },
        setChangeHook(fn) { changeHook = fn; },
        // from another device (S6): same state, no hook
        // `at` is when the other device made the change (ms). A change of mine that is newer, or not sent yet, is kept.
        applyMark(item, mark, at) {
            if (!MARKS.includes(mark)) return false;
            const e = entry(item.id);
            if (state.pending[`mark:${item.id}`] || (at && e.markAt && e.markAt > at)) return false;
            if (e.mark === mark && e.set) return false;
            e.mark = mark; e.set = true; e.markAt = at || now();
            save();
            return true;
        },
        applyLastPlayed(item, t) {
            const e = entry(item.id);
            if (state.pending[`lastPlayedAt:${item.id}`] || Math.round(t) <= (e.lastPlayedAt || 0)) return false;   // never goes backwards
            e.lastPlayedAt = Math.round(t);
            save();
            return true;
        },
        applyWatch(contentKey, v, at) {
            if (!contentKey || !v || typeof v !== 'object') return false;
            const mine = state.watch[contentKey];
            if (state.pending[`watch:${contentKey}`] || (at && mine && mine.updatedAt > at)) return false;
            const e = { positionSec: Number(v.positionSec) || 0, durationSec: Number(v.durationSec) || 0, watched: !!v.watched, updatedAt: at || now() };
            if (mine && mine.playedSec !== undefined) e.playedSec = Math.max(mine.playedSec, e.positionSec);   // another device's pass counts as played
            if (mine && e.watched && mine.doneAt) { e.doneAt = mine.doneAt; e.doneBy = mine.doneBy; }
            if (mine && mine.autoHold && !e.watched) e.autoHold = true;
            state.watch[contentKey] = e;
            save();
            return true;
        },
        // ----- sending what the other devices have not seen -----
        clearPending(key, sentSeq) {
            if (state.pending[key] !== sentSeq) return false;     // changed again since: still to send
            delete state.pending[key];
            save();
            return true;
        },
        /** Unsent changes with their current values: [{ key, seq, field, itemId|contentKey, value }] */
        pendingChanges() {
            const out = [];
            for (const [key, sq] of Object.entries(state.pending)) {
                const i = key.indexOf(':');
                const field = key.slice(0, i), id = key.slice(i + 1);
                if (field === 'watch') { const w = state.watch[id]; if (w) out.push({ key, seq: sq, field, contentKey: id, value: { positionSec: w.positionSec, durationSec: w.durationSec, watched: !!w.watched } }); continue; }
                const e = state.items[id];
                if (!e) continue;
                out.push({ key, seq: sq, field, itemId: id, value: field === 'mark' ? e.mark : e.lastPlayedAt });
            }
            return out;
        },
        /** Everything that was set here (also before this build sent anything): marks, last played, watch. `at` is 0 when unknown. */
        allChanges() {
            const out = [];
            for (const [id, e] of Object.entries(state.items)) {
                if (e.set && MARKS.includes(e.mark)) out.push({ field: 'mark', itemId: id, value: e.mark, at: e.markAt || 0 });
                if (e.lastPlayedAt > 0) out.push({ field: 'lastPlayedAt', itemId: id, value: e.lastPlayedAt, at: e.lastPlayedAt });
            }
            for (const [ck, w] of Object.entries(state.watch)) out.push({ field: 'watch', contentKey: ck, value: { positionSec: w.positionSec, durationSec: w.durationSec, watched: !!w.watched }, at: w.updatedAt || 0 });
            return out;
        },
        isNetSeeded: () => !!state.netSeededAt,
        setNetSeeded() { state.netSeededAt = now(); save(); },
        // Season / "mark watched": keeps the position; unmarking also resets it to the start
        markWatched(contentKeys, watched = true) {
            for (const k of contentKeys || []) {
                if (!k) continue;
                const w = state.watch[k] || { positionSec: 0, durationSec: 0 };
                state.watch[k] = { positionSec: watched ? w.positionSec : 0, durationSec: w.durationSec, watched: !!watched, updatedAt: now(), playedSec: watched ? w.playedSec : 0 };
                if (watched) { state.watch[k].doneAt = now(); state.watch[k].doneBy = 'user'; } else state.watch[k].autoHold = true;
                if (state.watch[k].playedSec === undefined) delete state.watch[k].playedSec;
                const p = markPending(`watch:${k}`);
                changed({ contentKey: k, field: 'watch', value: { positionSec: state.watch[k].positionSec, durationSec: state.watch[k].durationSec, watched: !!watched }, ...p });
            }
            save();
            return true;
        },
        // Once, after the first refresh: copy marks from config.json for items found by path. Legacy keys stay.
        importLegacy(items) {
            if (state.migratedFromConfigAt || !legacy) return false;
            for (const item of items) {
                const mark = legacyMark(item);
                if (mark !== 'none') entry(item.id).mark = mark;
            }
            state.migratedFromConfigAt = now();
            save();
            return true;
        },
        isMigrated: () => !!state.migratedFromConfigAt
    };
}

module.exports = { createItemState, MARKS };
