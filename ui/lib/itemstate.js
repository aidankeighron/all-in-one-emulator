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
    let state = { schemaVersion: 1, migratedFromConfigAt: null, items: {}, watch: {} };
    let writable = true;
    {
        const r = jsonstore.readVersioned(file, 1);
        if (r.value) {
            state = { schemaVersion: 1, migratedFromConfigAt: r.value.migratedFromConfigAt || null, items: r.value.items || {}, watch: r.value.watch || {} };
            if (r.newer) { writable = false; log('[ITEMS] newer file, not writing'); }
        }
    }
    const save = () => {
        if (!writable) return;
        try { jsonstore.writeJsonAtomic(file, state); } catch (err) { log(`[ITEMS] could not write state.json: ${err.message}`); }
    };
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
            e.mark = mark; e.set = true;
            save();
            changed({ itemId: item.id, field: 'mark', value: mark });
            return true;
        },
        recordPlayed(item, t = now()) {
            entry(item.id).lastPlayedAt = Math.round(t);
            save();
            changed({ itemId: item.id, field: 'lastPlayedAt', value: Math.round(t) });
            return true;
        },
        getWatch: contentKey => state.watch[contentKey] || null,
        setWatch(contentKey, { positionSec, durationSec, watched }) {
            if (!contentKey) return false;
            state.watch[contentKey] = { positionSec: positionSec || 0, durationSec: durationSec || 0, watched: !!watched, updatedAt: now() };
            save();
            changed({ contentKey, field: 'watch', value: { positionSec: positionSec || 0, durationSec: durationSec || 0, watched: !!watched } });
            return true;
        },
        setChangeHook(fn) { changeHook = fn; },
        // from another device (S6): same state, no hook
        applyMark(item, mark) {
            if (!MARKS.includes(mark)) return false;
            const e = entry(item.id);
            e.mark = mark; e.set = true;
            save();
            return true;
        },
        applyLastPlayed(item, t) {
            const e = entry(item.id);
            e.lastPlayedAt = Math.round(t);
            save();
            return true;
        },
        applyWatch(contentKey, v) {
            if (!contentKey || !v || typeof v !== 'object') return false;
            state.watch[contentKey] = { positionSec: Number(v.positionSec) || 0, durationSec: Number(v.durationSec) || 0, watched: !!v.watched, updatedAt: now() };
            save();
            return true;
        },
        // Season / "mark watched": keeps the position; unmarking also resets it to the start
        markWatched(contentKeys, watched = true) {
            for (const k of contentKeys || []) {
                if (!k) continue;
                const w = state.watch[k] || { positionSec: 0, durationSec: 0 };
                state.watch[k] = { positionSec: watched ? w.positionSec : 0, durationSec: w.durationSec, watched: !!watched, updatedAt: now() };
                changed({ contentKey: k, field: 'watch', value: { positionSec: state.watch[k].positionSec, durationSec: state.watch[k].durationSec, watched: !!watched } });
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
