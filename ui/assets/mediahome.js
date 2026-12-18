// Pure helpers for the Media page (movies + shows): status colour, how the items are laid out in rows or on shelves, and
// where a move goes. No DOM. Loaded by index.html (window.MediaHome) and by node:test (module.exports).
(function (root) {
    // gold = starred, green = watched / finished, orange = not watched. Backlog is orange with a small mark (see backlogOf).
    function statusOf(t) {
        if (t.favorite || t.status === 'star') return 'fav';
        if (t.kind === 'movie' ? t.watched : (t.kind === 'show' && t.unwatched === 0)) return 'done';
        return 'new';
    }
    const backlogOf = t => !!(t.backlog || t.status === 'backlog') && statusOf(t) === 'new';

    // Items to resume, newest first, at most n
    function continueRow(items, n) {
        return items.filter(t => t.resume).sort((a, b) => (b.resume.updatedAt || 0) - (a.resume.updatedAt || 0)).slice(0, n);
    }

    // layout 'rows': page 0 starts with a row of what you are in the middle of, the rest follows in the usual order.
    // layout 'shelf': one page, Movies then Series.
    // Returns { pages: [flat item list], rows: [[{ label, items }]] } (rows[p] are the visible rows of page p, none empty).
    function build(items, layout, cols, perPage) {
        if (layout === 'shelf') {
            const movies = items.filter(t => t.kind === 'movie'), shows = items.filter(t => t.kind === 'show');
            const rows = [movies.length ? { label: 'Movies', items: movies } : null, shows.length ? { label: 'Series', items: shows } : null].filter(Boolean);
            return { pages: rows.length ? [rows.flatMap(r => r.items)] : [], rows: rows.length ? [rows] : [] };
        }
        const cw = continueRow(items, cols);
        const taken = new Set(cw);
        const rest = items.filter(t => !taken.has(t));
        const pages = [], rows = [];
        const chunkRows = (list, label, first) => {
            const out = [];
            for (let i = 0; i < list.length; i += cols) out.push({ label: out.length || !first ? null : label, items: list.slice(i, i + cols) });
            return out;
        };
        let at = 0;
        const firstCap = cw.length ? perPage - cols : perPage;
        const take = n => { const part = rest.slice(at, at + n); at += n; return part; };
        let part = take(Math.max(cols, firstCap));
        const pageRows = [];
        if (cw.length) pageRows.push({ label: 'Continue watching', items: cw });
        pageRows.push(...chunkRows(part, 'Movies & series', true));
        if (pageRows.length) { pages.push(pageRows.flatMap(r => r.items)); rows.push(pageRows); }
        while (at < rest.length) {
            const more = chunkRows(take(perPage), 'Movies & series', true);
            pages.push(more.flatMap(r => r.items)); rows.push(more);
        }
        return { pages, rows };
    }

    // One step from flat index idx over rows of the given lengths. `out` says which edge it left through.
    function move(lengths, idx, dir, proportional) {
        let r = 0, c = idx;
        while (r < lengths.length - 1 && c >= lengths[r]) { c -= lengths[r]; r++; }
        const start = r => lengths.slice(0, r).reduce((a, b) => a + b, 0);
        if (dir === 'left') return c > 0 ? { idx: idx - 1, out: null } : { idx, out: 'left' };
        if (dir === 'right') return c < lengths[r] - 1 ? { idx: idx + 1, out: null } : { idx, out: 'right' };
        const nr = r + (dir === 'down' ? 1 : -1);
        if (nr < 0) return { idx, out: 'up' };
        if (nr >= lengths.length) return { idx, out: 'down' };
        const nc = proportional && lengths[r] > 1 ? Math.round(c * (lengths[nr] - 1) / (lengths[r] - 1)) : Math.min(c, lengths[nr] - 1);
        return { idx: start(nr) + nc, out: null };
    }
    // Column to land in when coming back into the rows from above or below
    function entry(lengths, edge, col) {
        const r = edge === 'bottom' ? lengths.length - 1 : 0;
        return lengths.slice(0, r).reduce((a, b) => a + b, 0) + Math.max(0, Math.min(col, lengths[r] - 1));
    }
    // Deterministic shade for a spine so neighbours differ a little
    function tone(t) {
        let h = 0; for (const ch of t.title || '') h = (h * 31 + ch.charCodeAt(0)) >>> 0;
        return { hue: (h % 9) - 4, height: h % 5 };
    }

    const api = { statusOf, backlogOf, continueRow, build, move, entry, tone };
    if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.MediaHome = api;
})(typeof window !== 'undefined' ? window : globalThis);
