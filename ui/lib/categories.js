// The categories of the home grid, built from emulators.json (so a new emulator needs no code change) plus the built-in
// virtual and media categories. Pure: no file or network access.
const VIRTUAL = [
    { id: 'everything', name: 'Everything', type: 'virtual', rule: 'all', alwaysShow: true },
    { id: 'favorites', name: 'Favorites', type: 'virtual', rule: 'starred' },
    { id: 'recent', name: 'Recently played', type: 'virtual', rule: 'recent' },
    { id: 'continue', name: 'Continue watching', type: 'virtual', rule: 'continue' }
];
const MEDIA = [
    { id: 'movies', name: 'Movies', type: 'movies' },
    { id: 'series', name: 'Series', type: 'series' }
];

const capitalised = s => (s ? s[0].toUpperCase() + s.slice(1) : s);

function buildCategories(manifest) {
    const list = VIRTUAL.map(c => ({ ...c }));
    const seen = new Set(list.concat(MEDIA).map(c => c.id));
    for (const emu of (manifest && manifest.emulators) || []) {
        const names = new Map();
        for (const c of emu.categories || []) if (c && typeof c.folder === 'string') names.set(c.folder.toLowerCase(), c.name);
        for (const folder of (emu.folders || []).map(f => String(f).toLowerCase())) {
            if (seen.has(folder)) continue;
            seen.add(folder);
            list.push({ id: folder, name: names.get(folder) || capitalised(folder), type: 'emulator', emulator: emu.id, folder });
        }
    }
    list.push(...MEDIA.map(c => ({ ...c })));
    return list.map((c, order) => ({ ...c, order, alwaysShow: !!c.alwaysShow }));
}

module.exports = { buildCategories };
