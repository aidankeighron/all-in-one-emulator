// Finds movies and episodes under the media folder: <mediaDir>/Movies/... and <mediaDir>/Series/<Show>/...
const fs = require('fs');
const path = require('path');
const { VIDEO_EXT, parseEpisode, parseMovie } = require('../importer/classify');

const SAMPLE_MAX = 100 * 1024 * 1024;
const SEASON_DIR = /^(?:season|series|s)[ ._-]?(\d{1,2})$/i;

function walk(dir, rel = []) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    const out = [];
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.name.startsWith('.')) continue;
        if (e.isDirectory()) out.push(...walk(path.join(dir, e.name), [...rel, e.name]));
        else if (e.isFile() && VIDEO_EXT.has(path.extname(e.name).slice(1).toLowerCase())) out.push({ rel: [...rel, e.name], abs: path.join(dir, e.name) });
    }
    return out;
}

const tidy = s => s.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();

function scanMedia(mediaDir) {
    if (!mediaDir || !fs.existsSync(mediaDir)) return [];
    const out = [];
    const skipSample = (f, base) => {
        if (!/(^|[^a-z])sample([^a-z]|$)/i.test(base)) return false;
        try { return fs.statSync(f).size < SAMPLE_MAX; } catch { return true; }
    };
    for (const f of walk(path.join(mediaDir, 'Movies'), ['Movies'])) {
        const name = f.rel[f.rel.length - 1];
        const base = name.slice(0, name.length - path.extname(name).length);
        if (skipSample(f.abs, base)) continue;
        const folder = f.rel.length > 2 ? f.rel[1] : null;
        const parsed = parseMovie(folder || base);
        out.push({ path: f.rel.join('/'), kind: 'movie', categoryId: 'movies', title: parsed.title || tidy(base), media: { folder: folder ? `Movies/${folder}` : `Movies/${base}`, ...(parsed.year ? { year: parsed.year } : {}) } });
    }
    for (const f of walk(path.join(mediaDir, 'Series'), ['Series'])) {
        const name = f.rel[f.rel.length - 1];
        const base = name.slice(0, name.length - path.extname(name).length);
        if (skipSample(f.abs, base)) continue;
        if (f.rel.length < 3) continue; // a loose file directly in Series has no show folder
        const show = f.rel[1];
        const dirs = f.rel.slice(1, -1).reverse();      // nearest folder first
        const ep = parseEpisode(base, dirs);
        const sd = f.rel.slice(2, -1).map(n => (/^specials?$/i.test(n) ? 0 : (SEASON_DIR.exec(n) || [])[1])).find(v => v !== undefined);
        const folderSeason = sd === undefined ? undefined : Number(sd);
        const season = ep ? ep.season : (folderSeason !== undefined ? folderSeason : 1);
        const epNo = ep ? ep.episode : null;
        out.push({
            path: f.rel.join('/'), kind: 'episode', categoryId: 'series',
            title: ep ? `${tidy(show)} S${String(season).padStart(2, '0')}E${String(epNo).padStart(2, '0')}` : tidy(base),
            media: { show, season, episode: epNo, ...(ep && ep.episodeEnd ? { episodeEnd: ep.episodeEnd } : {}), folder: `Series/${show}` }
        });
    }
    return out;
}

module.exports = { scanMedia };
