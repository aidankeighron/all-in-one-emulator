const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scanMedia } = require('../ui/lib/media/scan');

function tree() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-'));
    const put = (rel, bytes = 'x') => { const f = path.join(d, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, bytes); };
    put('Movies/The Matrix (1999)/The.Matrix.1999.1080p.mkv');
    put('Movies/Loose Film.mp4');
    put('Series/Show/Season 01/Show - S01E02.mkv');
    put('Series/Show/Season 01/Show - S01E01-E02.mkv');
    put('Series/Show/Specials/Show - S00E01.mkv');
    put('Series/Show/Season 02/03 - Name.mkv');
    put('Series/Show/extras.mkv');
    put('Movies/.emumenu-trash/x.mkv');
    put('Movies/Film (2000)/sample.mkv');
    put('Movies/Film (2000)/notes.txt');
    return d;
}

test('movies and episodes are found with titles, years, seasons', () => {
    const d = tree();
    const all = scanMedia(d);
    const by = p => all.find(x => x.path === p);
    const m = by('Movies/The Matrix (1999)/The.Matrix.1999.1080p.mkv');
    assert.strictEqual(m.kind, 'movie'); assert.strictEqual(m.categoryId, 'movies');
    assert.strictEqual(m.title, 'The Matrix'); assert.strictEqual(m.media.year, 1999);
    assert.strictEqual(m.media.folder, 'Movies/The Matrix (1999)');
    assert.strictEqual(by('Movies/Loose Film.mp4').title, 'Loose Film');
    const e = by('Series/Show/Season 01/Show - S01E02.mkv');
    assert.deepStrictEqual([e.kind, e.media.show, e.media.season, e.media.episode], ['episode', 'Show', 1, 2]);
    assert.strictEqual(by('Series/Show/Season 01/Show - S01E01-E02.mkv').media.episodeEnd, 2);
    assert.strictEqual(by('Series/Show/Specials/Show - S00E01.mkv').media.season, 0);
    const numbered = by('Series/Show/Season 02/03 - Name.mkv');
    assert.deepStrictEqual([numbered.media.season, numbered.media.episode], [2, 3]);
    assert.strictEqual(by('Series/Show/extras.mkv').media.episode, null);
});

test('hidden folders, small samples and non-video files are ignored; a missing folder gives []', () => {
    const d = tree();
    const paths = scanMedia(d).map(x => x.path);
    assert.ok(!paths.some(p => p.includes('emumenu') || p.includes('sample') || p.endsWith('.txt')));
    assert.deepStrictEqual(scanMedia(path.join(d, 'nope')), []);
});
