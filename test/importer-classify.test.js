const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { classify } = require('../ui/lib/importer/classify');
const manifest = require('../emulators.json');

const GB = 1024 ** 3;
const pick = (g, keys) => Object.fromEntries(keys.filter(k => g[k] !== undefined).map(k => [k, g[k]]));

const MOVIES = [
    ['The.Matrix.1999.1080p.BluRay.x264-GRP.mkv', 'The Matrix', 1999, 'sure'],
    ['Movie (2019).mp4', 'Movie', 2019, 'sure'],
    ['Blade Runner 2049 (2017) [2160p] HDR.mkv', 'Blade Runner 2049', 2017, 'sure'],
    ['2012.2009.720p.WEB-DL.mkv', '2012', 2009, 'sure'],
    ['Some Movie.mkv', 'Some Movie', undefined, 'guess'],
    ['Spirited_Away_2001_DVDRip.avi', 'Spirited Away', 2001, 'sure'],
    ['[GRP] Akira (1988) 1080p.mkv', 'Akira', 1988, 'sure'],
    ['Heat.1995.REMASTERED.1080p.BluRay.mkv', 'Heat', 1995, 'sure'],
];
for (const [name, title, year, conf] of MOVIES) {
    test(`movie: ${name}`, async () => {
        const g = await classify(name, { size: 2 * GB, manifest });
        assert.deepStrictEqual(pick(g, ['kind', 'categoryId', 'title', 'year', 'confidence']),
            pick({ kind: 'movie', categoryId: 'movies', title, year, confidence: conf }, ['kind', 'categoryId', 'title', 'year', 'confidence']));
    });
}

const EPISODES = [
    ['Show.Name.S01E02.720p.mkv', 'Show Name', 1, 2, undefined],
    ['show name s1e2.mkv', 'show name', 1, 2, undefined],
    ['Show Name - S03E10 - Title.mp4', 'Show Name', 3, 10, undefined],
    ['Show 1x03.avi', 'Show', 1, 3, undefined],
    ['Foo S01E01-E02.mkv', 'Foo', 1, 1, 2],
    ['Foo.S01E01E02.mkv', 'Foo', 1, 1, 2],
    ['Another.Show.S10E105.1080p.WEB.mkv', 'Another Show', 10, 105, undefined],
];
for (const [name, show, season, episode, episodeEnd] of EPISODES) {
    test(`episode: ${name}`, async () => {
        const g = await classify(name, { size: 500 * 1024 * 1024, manifest });
        assert.strictEqual(g.kind, 'episode');
        assert.strictEqual(g.categoryId, 'series');
        assert.strictEqual(g.show, show);
        assert.strictEqual(g.season, season);
        assert.strictEqual(g.episode, episode);
        assert.strictEqual(g.episodeEnd, episodeEnd);
        assert.strictEqual(g.confidence, 'sure');
    });
}

test('episode: Season N / Episode N folders', async () => {
    const g = await classify('/media/dl/Cool Show/Season 2/Episode 5.mkv', { size: GB, manifest });
    assert.deepStrictEqual(pick(g, ['kind', 'show', 'season', 'episode', 'confidence']), { kind: 'episode', show: 'Cool Show', season: 2, episode: 5, confidence: 'guess' });
});
test('episode: Season N folder with bare number', async () => {
    const g = await classify('/dl/Cool Show/Season 1/03 - Title.mkv', { size: GB, manifest });
    assert.strictEqual(g.kind, 'episode');
    assert.strictEqual(g.episode, 3);
});

test('samples under 100 MB are unknown, large ones are not', async () => {
    const small = await classify('sample.mkv', { size: 50 * 1024 * 1024, manifest });
    assert.strictEqual(small.kind, 'unknown');
    assert.match(small.reason, /looks like a sample/);
    const rel = await classify('Movie.2020.Sample.mkv', { size: 20 * 1024 * 1024, manifest });
    assert.strictEqual(rel.kind, 'unknown');
    const big = await classify('Sample Size Matters 2020.mkv', { size: 2 * GB, manifest });
    assert.strictEqual(big.kind, 'movie');
});

test('archives and subtitles', async () => {
    for (const n of ['a.zip', 'a.RAR', 'a.7z']) assert.strictEqual((await classify(n, { manifest })).kind, 'archive');
    for (const n of ['a.srt', 'a.ass', 'a.ssa', 'a.vtt', 'a.sub', 'a.idx']) assert.strictEqual((await classify(n, { manifest })).kind, 'subtitle');
});

test('junk is unknown', async () => {
    for (const n of ['readme.txt', 'photo.jpg', 'noext', 'setup.exe']) {
        const g = await classify(n, { size: 10, manifest });
        assert.strictEqual(g.kind, 'unknown', n);
        assert.strictEqual(g.confidence, 'none');
    }
});

function gc() { const b = Buffer.alloc(0x100); b.writeUInt32BE(0xc2339f3d, 0x1c); return b; }
function wii() { const b = Buffer.alloc(0x100); b.writeUInt32BE(0x5d1c9ea3, 0x18); return b; }
function rvz(type) { const b = Buffer.alloc(0x100); b.write('RVZ\x01', 0, 'latin1'); b.writeUInt32BE(type, 0x48); return b; }

test('games are sorted by header', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'classify-'));
    try {
        const w = (n, buf) => { const p = path.join(dir, n); fs.writeFileSync(p, buf); return p; };
        const cases = [
            [w('Mario Kart (USA).iso', wii()), 'wii', 'sure'],
            [w('Melee.iso', gc()), 'gamecube', 'sure'],
            [w('a.rvz', rvz(1)), 'gamecube', 'sure'],
            [w('b.rvz', rvz(2)), 'wii', 'sure'],
            [w('c.wbfs', Buffer.alloc(16)), 'wii', 'sure'],
            [w('d.gcm', Buffer.alloc(16)), 'gamecube', 'sure'],
            [w('e.wad', Buffer.alloc(16)), 'wii', 'sure'],
            [w('Zelda [0100ABC][v0].nsp', Buffer.alloc(16)), 'switch', 'sure'],
            [w('f.xci', Buffer.alloc(16)), 'switch', 'sure'],
            [w('g.nro', Buffer.alloc(16)), 'switch', 'guess'],
        ];
        for (const [file, cat, conf] of cases) {
            const g = await classify(file, { size: 16, manifest });
            assert.strictEqual(g.kind, 'game', file);
            assert.strictEqual(g.categoryId, cat, file);
            assert.strictEqual(g.confidence, conf, file);
        }
        const unclear = await classify(w('h.iso', Buffer.alloc(0x100)), { size: 0x100, manifest });
        assert.strictEqual(unclear.kind, 'game');
        assert.strictEqual(unclear.categoryId, undefined);
        assert.strictEqual(unclear.confidence, 'none');
        const ciso = await classify(w('i.ciso', Buffer.alloc(16)), { size: 16, manifest });
        assert.strictEqual(ciso.categoryId, undefined);   // Wii or GameCube: cannot tell
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
