// Works out what a found file is: a game (and which console folder), a movie, a TV episode, an archive, a subtitle,
// or unknown. Pure name and header rules; nothing here moves or reads more than a few header bytes.
const path = require('path');
const roms = require('../roms');

const VIDEO_EXT = new Set(['mkv', 'mp4', 'm4v', 'avi', 'mov', 'wmv', 'webm', 'ts', 'm2ts', 'mpg', 'mpeg', 'flv']);
const SUB_EXT = new Set(['srt', 'ass', 'ssa', 'vtt', 'sub', 'idx']);
const ARCHIVE_EXT = new Set(['zip', 'rar', '7z']);
const SAMPLE_MAX = 100 * 1024 * 1024;

// Release-name junk: the title ends at the first of these
const JUNK = /\b(480p|576p|720p|1080p|1080i|2160p|4k|uhd|hdr10?|dv|bluray|blu-ray|bdrip|brrip|dvdrip|webrip|web-dl|webdl|web|hdtv|hdrip|remux|x264|x265|h\.?264|h\.?265|hevc|avc|xvid|divx|aac|ac3|dts|ddp?5\.1|atmos|10bit|proper|repack|extended|unrated|remastered|multi|dual)\b/i;

const tidy = s => s.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').replace(/^[\s\-–]+|[\s\-–]+$/g, '').trim();
const stripExt = name => name.slice(0, name.length - path.extname(name).length);

// Text before the first junk token, with brackets like [GROUP] removed
function cutJunk(text) {
    const t = text.replace(/\[[^\]]*\]/g, ' ');
    const m = JUNK.exec(t);
    return tidy(m ? t.slice(0, m.index) : t);
}

const EP_PATTERNS = [
    /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]?e(\d{1,3})(?:[ ._-]?(?:e|-e?)(\d{1,3}))?/i,   // S01E02, s1e2, S01E01-E02, S01E01E02
    /(?:^|[^a-z0-9])(\d{1,2})x(\d{2,3})(?:-(\d{2,3}))?(?![a-z0-9])/i,                 // 1x02
];

function parseEpisode(base, parentNames) {
    for (const re of EP_PATTERNS) {
        const m = re.exec(base);
        if (m) {
            const before = cutJunk(base.slice(0, m.index + (/^[^a-z0-9]/i.test(m[0]) ? 0 : 0)));
            return { season: +m[1], episode: +m[2], episodeEnd: m[3] ? +m[3] : undefined, show: before, sure: true };
        }
    }
    // Season N / Episode N folders
    const seasonDir = parentNames.map(n => /^(?:season|series|s)[ ._-]?(\d{1,2})$/i.exec(n)).find(Boolean);
    if (seasonDir) {
        const idx = parentNames.findIndex(n => /^(?:season|series|s)[ ._-]?(\d{1,2})$/i.test(n));
        const e = /^(?:episode|ep|e)?[ ._-]?(\d{1,3})(?![0-9a-z])/i.exec(base);
        if (e) return { season: +seasonDir[1], episode: +e[1], show: tidy(parentNames[idx + 1] || ''), sure: false };
    }
    return null;
}

function parseMovie(base) {
    // the last (Year) or .Year. that is not the very start of the name
    const re = /(?:^|[\s.(_\[-])((?:19|20)\d\d)(?=$|[\s.)_\]-])/g;
    let m, year;
    while ((m = re.exec(base))) if (m.index > 0) year = { y: +m[1], index: m.index };
    if (year) {
        const title = cutJunk(base.slice(0, year.index));
        if (title) return { title, year: year.y, sure: true };
    }
    const title = cutJunk(base);
    return { title: title || tidy(base), sure: false };
}

// opts: { size, manifest }; file may be a path or just a name (headers are read only when the file exists)
async function classify(file, { size = null, manifest } = {}) {
    const name = path.basename(file);
    const ext = path.extname(name).slice(1).toLowerCase();
    const base = stripExt(name);
    const out = (kind, confidence, reason, extra = {}) => ({ kind, confidence, reason, ...extra });

    if (ARCHIVE_EXT.has(ext)) return out('archive', 'sure', 'Archive: its contents are checked after it is unpacked');
    if (SUB_EXT.has(ext)) return out('subtitle', 'sure', 'Subtitle file: moves with the video that has the same name');

    const gameExts = new Set(manifest ? manifest.emulators.flatMap(e => e.extensions) : []);
    if (gameExts.has(ext)) {
        let folder;
        try { folder = await roms.detectFolder(file, ext, manifest); } catch { /* unreadable header */ }
        const sureByHeader = ['iso', 'rvz', 'wia', 'wbfs', 'wad', 'gcm'].includes(ext);
        if (folder) {
            return out('game', sureByHeader || ext === 'nsp' || ext === 'xci' ? 'sure' : 'guess',
                `${ext.toUpperCase()} ${sureByHeader ? 'disc header' : 'file type'} says ${folder}`,
                { categoryId: folder, title: roms.cleanTitle(base) });
        }
        return out('game', 'none', `A .${ext} game file, but the console could not be told`, { title: roms.cleanTitle(base) });
    }

    if (VIDEO_EXT.has(ext)) {
        if (size != null && size < SAMPLE_MAX && /(^|[^a-z])sample([^a-z]|$)/i.test(base)) {
            return out('unknown', 'none', 'looks like a sample');
        }
        const parents = path.dirname(file).split(/[\\/]/).filter(Boolean).reverse().slice(0, 3);
        const ep = parseEpisode(base, parents);
        if (ep) {
            const show = ep.show || tidy(parents.find(n => !/^(?:season|series|s)[ ._-]?\d{1,2}$/i.test(n)) || '');
            return out('episode', ep.sure && show ? 'sure' : 'guess',
                `Episode pattern S${String(ep.season).padStart(2, '0')}E${String(ep.episode).padStart(2, '0')}`,
                { categoryId: 'series', show: show || undefined, season: ep.season, episode: ep.episode, ...(ep.episodeEnd ? { episodeEnd: ep.episodeEnd } : {}) });
        }
        const mv = parseMovie(base);
        return out('movie', mv.sure ? 'sure' : 'guess', mv.sure ? 'Title and year found in the file name' : 'No year in the file name, title is a guess',
            { categoryId: 'movies', title: mv.title, ...(mv.year ? { year: mv.year } : {}) });
    }
    return out('unknown', 'none', `Not a game, movie or archive type (.${ext || 'no extension'})`);
}

module.exports = { classify, VIDEO_EXT, SUB_EXT, ARCHIVE_EXT, parseEpisode, parseMovie };
