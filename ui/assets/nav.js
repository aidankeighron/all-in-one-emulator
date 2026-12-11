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

    // Hysteresis: pressed above 0.6, released below 0.3. `ltPress` / `rtPress` are true only on the frame it goes down.
    function triggerEdges(prev, values) {
        const next = (was, v) => (was ? v > 0.3 : v > 0.6);
        const lt = next(!!prev.lt, values.lt || 0);
        const rt = next(!!prev.rt, values.rt || 0);
        return { lt, rt, ltPress: lt && !prev.lt, rtPress: rt && !prev.rt };
    }

    const KEY = 'emumenu.nav.v1';
    const defaults = () => ({ v: 1, category: 'games', pages: {} });
    function readMemory(storage) {
        try {
            const m = JSON.parse(storage.getItem(KEY));
            if (m && m.v === 1 && typeof m.category === 'string' && m.pages && typeof m.pages === 'object') return m;
        } catch { /* unavailable or damaged: start fresh */ }
        return defaults();
    }
    function writeMemory(storage, mem) {
        try { storage.setItem(KEY, JSON.stringify(mem)); } catch { /* private mode: nothing remembered */ }
    }

    const api = { itemsIn, visibleCategories, stepCategory, pagesFor, triggerEdges, readMemory, writeMemory, tierRank, groupRank, sortTiered, MEMORY_KEY: KEY };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.Nav = api;
})(typeof window !== 'undefined' ? window : globalThis);
