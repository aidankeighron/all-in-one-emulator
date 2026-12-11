// The categories of the home grid, built from emulators.json (so a new emulator needs no code change) plus the built-in
// virtual and media categories. Pure: no file or network access.
const VIRTUAL = [
    { id: 'games', name: 'Games', type: 'virtual', rule: 'games', alwaysShow: true }
];
const MEDIA = [
    { id: 'movies', name: 'Movies', type: 'movies' },
    { id: 'series', name: 'Series', type: 'series' }
];

// Three pages only: Games (every emulator's games, local and on the other computer), Movies and Series
function buildCategories() {
    const list = [...VIRTUAL, ...MEDIA].map(c => ({ ...c }));
    return list.map((c, order) => ({ ...c, order, alwaysShow: !!c.alwaysShow }));
}

module.exports = { buildCategories };
