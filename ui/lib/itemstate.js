// Marks (star / backlog / none), last played and watch positions, keyed by item id (watch positions by content key).
// Lives in <configDir>/items/state.json. For schemaVersion 1 marks and last played are also mirrored into config.json
// (the old keys), and reads merge both, so an older build keeps working and nothing is lost on rollback.
const jsonstore = require('./jsonstore');

const MARKS = ['none', 'star', 'backlog'];

function createItemState({ file, legacy, now = Date.now, log = console.log } = {}) {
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
            return e && MARKS.includes(e.mark) && e.mark !== 'none' ? e.mark : legacyMark(item);
        },
        getLastPlayed(item) {
            const mine = (state.items[item.id] && state.items[item.id].lastPlayedAt) || 0;
            const old = legacy ? (legacy.getLastPlayed()[item.path] || 0) : 0;
            return Math.max(mine, old);
        },
        setMark(item, mark) {
            if (!MARKS.includes(mark)) return false;
            entry(item.id).mark = mark;
            save();
            if (legacy && (!item.root || item.root === 'games')) legacy.setGameStatus(item.path, mark);   // movies and shows are not in config.json
            return true;
        },
        recordPlayed(item, t = now()) {
            entry(item.id).lastPlayedAt = Math.round(t);
            save();
            if (legacy) legacy.recordLastPlayed(item.path, t);
            return true;
        },
        getWatch: contentKey => state.watch[contentKey] || null,
        setWatch(contentKey, { positionSec, durationSec, watched }) {
            if (!contentKey) return false;
            state.watch[contentKey] = { positionSec: positionSec || 0, durationSec: durationSec || 0, watched: !!watched, updatedAt: now() };
            save();
            return true;
        },
        // Season / "mark watched": keeps the position; unmarking also resets it to the start
        markWatched(contentKeys, watched = true) {
            for (const k of contentKeys || []) {
                if (!k) continue;
                const w = state.watch[k] || { positionSec: 0, durationSec: 0 };
                state.watch[k] = { positionSec: watched ? w.positionSec : 0, durationSec: w.durationSec, watched: !!watched, updatedAt: now() };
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
