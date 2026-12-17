// Pure navigation helpers for the home grid: which items a category shows, paging, category stepping, trigger edges and
// remembered pages. No DOM. Loaded by index.html (window.Nav) and by node:test (module.exports).
(function (root) {
    // Tier rank: starred, backlog, the rest, then games from the other computer. Same rules as the server's sort.
    function tierRank(g) {
        return g.remote ? 3 : (g.favorite || g.status === 'star') ? 0 : (g.backlog || g.status === 'backlog') ? 1 : 2;
    }
    // Games first, then movies and shows, then games from the other computer
    function groupRank(g) { return g.remote ? 2 : (g.kind === 'movie' || g.kind === 'show') ? 1 : 0; }
    function sortTiered(list) {
        return list.slice().sort((a, b) => (groupRank(a) - groupRank(b)) || (tierRank(a) - tierRank(b)) || ((b.lastPlayed || 0) - (a.lastPlayed || 0)) || a.title.localeCompare(b.title));
    }

    function itemsIn(categoryId, categories, items) {
        const cat = categories.find(c => c.id === categoryId);
        if (!cat) return sortTiered(items);
        if (cat.type === 'virtual') {
            if (cat.rule === 'starred') return sortTiered(items.filter(g => !g.remote && (g.favorite || g.status === 'star')));
            if (cat.rule === 'recent') return items.filter(g => !g.remote && g.lastPlayed > 0).sort((a, b) => (b.lastPlayed - a.lastPlayed) || a.title.localeCompare(b.title));
            if (cat.rule === 'continue') return items.filter(g => !g.remote && g.resume).sort((a, b) => (b.resume.updatedAt || 0) - (a.resume.updatedAt || 0));   // S3 fills `resume`
            if (cat.rule === 'games') return sortTiered(items.filter(g => g.categoryId !== 'movies' && g.categoryId !== 'series'));
            return sortTiered(items);
        }
        return sortTiered(items.filter(g => g.categoryId === cat.id));
    }

    // The two home modes: Games (every game) and Media (movies and shows together)
    const isMedia = g => g.kind === 'movie' || g.kind === 'show';
    function itemsForMode(mode, categories, items) {
        if (mode === 'media') return sortTiered(items.filter(g => !g.remote && isMedia(g)));
        return itemsIn('games', categories, items);
    }

    function visibleCategories(categories, items) {
        return categories.filter(c => c.alwaysShow || itemsIn(c.id, categories, items).length > 0);
    }

    function stepCategory(visible, currentId, delta) {
        if (!visible.length) return currentId;
        const i = visible.findIndex(c => c.id === currentId);
        if (i < 0) return visible[0].id;
        return visible[(i + delta + visible.length) % visible.length].id;
    }

    // Local items first, then remote ones starting on a page of their own
    function pagesFor(items, perPage) {
        const pages = [];
        const chunk = list => { for (let i = 0; i < list.length; i += perPage) pages.push(list.slice(i, i + perPage)); };
        chunk(items.filter(g => !g.remote));
        chunk(items.filter(g => g.remote));
        return pages;
    }

    // A trigger counts as pulled at half way and let go below a quarter, so it never needs a full pull and a trigger
    // resting near the line does not flicker. `ltPress` / `rtPress` are true only on the frame it goes down.
    const TRIGGER_PRESS = 0.5, TRIGGER_RELEASE = 0.25;
    function triggerEdges(prev, values) {
        const next = (was, v) => (was ? v > TRIGGER_RELEASE : v >= TRIGGER_PRESS);
        const lt = next(!!prev.lt, values.lt || 0);
        const rt = next(!!prev.rt, values.rt || 0);
        return { lt, rt, ltPress: lt && !prev.lt, rtPress: rt && !prev.rt };
    }

    const KEY = 'emumenu.nav.v1';
    const defaults = () => ({ v: 1, category: 'games', mode: 'games', pages: {} });
    function readMemory(storage) {
        try {
            const m = JSON.parse(storage.getItem(KEY));
            if (m && m.v === 1 && typeof m.category === 'string' && m.pages && typeof m.pages === 'object') return { ...m, mode: m.mode === 'media' ? 'media' : 'games' };
        } catch { /* unavailable or damaged: start fresh */ }
        return defaults();
    }
    function writeMemory(storage, mem) {
        try { storage.setItem(KEY, JSON.stringify(mem)); } catch { /* private mode: nothing remembered */ }
    }

    const api = { itemsIn, itemsForMode, visibleCategories, stepCategory, pagesFor, triggerEdges, TRIGGER_PRESS, TRIGGER_RELEASE, readMemory, writeMemory, tierRank, groupRank, sortTiered, MEMORY_KEY: KEY };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.Nav = api;
})(typeof window !== 'undefined' ? window : globalThis);
