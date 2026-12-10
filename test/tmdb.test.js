const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTmdb } = require('../ui/lib/media/tmdb');

const KEY32 = 'abcdef0123456789abcdef0123456789';
const TOKEN = `eyJhbGciOiJIUzI1NiJ9.${'x'.repeat(60)}.sig`;

function setup({ key = KEY32, handlers = {} } = {}) {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-'));
    const calls = [];
    const logs = [];
    const fetchImpl = async (url, opts = {}) => {
        calls.push({ url: String(url), headers: opts.headers || {} });
        for (const [pat, fn] of Object.entries(handlers)) if (String(url).includes(pat)) return fn(String(url), calls.length);
        if (String(url).includes('/search/movie')) return json({ results: [{ id: 603, title: 'The Matrix', release_date: '1999-03-30', poster_path: '/m.jpg' }, { id: 1, title: 'Other Thing', release_date: '2000-01-01' }] });
        if (String(url).includes('/search/tv')) return json({ results: [{ id: 7, name: 'Show', first_air_date: '2010-01-01', poster_path: '/s.jpg' }] });
        if (String(url).includes('/season/1')) return json({ episodes: [{ episode_number: 1, name: 'Pilot' }] });
        if (String(url).includes('/movie/603') || String(url).includes('/tv/7')) return json({ title: 'The Matrix', name: 'Show', overview: 'o', release_date: '1999-03-30', poster_path: '/m.jpg' });
        if (String(url).includes('image.tmdb.org')) return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
        if (String(url).includes('/configuration')) return json({ images: {} });
        return { ok: false, status: 404, json: async () => ({}) };
    };
    const tmdb = createTmdb({ getKey: () => key, cacheDir, fetchImpl, sleep: async () => {}, minIntervalMs: 0, log: (...a) => logs.push(a.join(' ')) });
    return { tmdb, calls, logs, cacheDir };
}
const json = body => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body });

test('no key: no network call at all', async () => {
    const s = setup({ key: '' });
    assert.equal(s.tmdb.enabled(), false);
    assert.deepEqual(await s.tmdb.search('movie', 'The Matrix', 1999), []);
    assert.equal(await s.tmdb.matchFor('movie:The Matrix', { type: 'movie', query: 'The Matrix' }), null);
    const r = await s.tmdb.fetchAll([{ matchKey: 'movie:x', type: 'movie', query: 'x' }]);
    assert.equal(r.skipped, true);
    assert.equal(await s.tmdb.details('movie', 603), null);
    assert.equal(s.calls.length, 0);
});

test('one search per new title; the second run is served from the cache', async () => {
    const s = setup();
    const entry = { matchKey: 'movie:The Matrix (1999)', type: 'movie', query: 'The Matrix', year: 1999 };
    await s.tmdb.fetchAll([entry]);
    const first = s.calls.length;
    assert.ok(s.calls.some(c => c.url.includes('/search/movie')));
    assert.ok(s.tmdb.posterFor(entry.matchKey), 'poster downloaded');
    await s.tmdb.fetchAll([entry]);
    assert.equal(s.calls.length, first, 'nothing fetched again');
});

test('v3 key goes in the query, a long token in the header', async () => {
    const a = setup({ key: KEY32 });
    await a.tmdb.search('movie', 'The Matrix');
    assert.match(a.calls[0].url, /api_key=abcdef/);
    assert.equal(a.calls[0].headers.Authorization, undefined);
    const b = setup({ key: TOKEN });
    await b.tmdb.search('movie', 'The Matrix');
    assert.ok(!b.calls[0].url.includes('api_key'));
    assert.equal(b.calls[0].headers.Authorization, `Bearer ${TOKEN}`);
});

test('429 backs off and then succeeds', async () => {
    let n = 0;
    const sleeps = [];
    const s = setup({ handlers: { '/search/movie': () => (++n === 1 ? { ok: false, status: 429, headers: { get: () => '3' }, json: async () => ({}) } : json({ results: [] })) } });
    const t = createTmdb({ getKey: () => KEY32, cacheDir: s.cacheDir, fetchImpl: async (u, o) => { s.calls.push({ url: u }); return n++ === 0 ? { ok: false, status: 429, headers: { get: () => '3' } } : json({ results: [] }); }, sleep: async ms => { sleeps.push(ms); }, minIntervalMs: 0 });
    assert.deepEqual(await t.search('movie', 'x'), []);
    assert.ok(sleeps.includes(3000));
});

test('errors and logs never contain the key', async () => {
    const s = setup({ handlers: { '/search/movie': () => ({ ok: false, status: 500, headers: { get: () => null }, json: async () => ({}) }) } });
    const origLog = console.log, origErr = console.error;
    const captured = [];
    console.log = (...a) => captured.push(a.join(' ')); console.error = (...a) => captured.push(a.join(' '));
    try {
        await s.tmdb.fetchAll([{ matchKey: 'movie:x', type: 'movie', query: 'x' }]);
        await assert.rejects(() => s.tmdb.search('movie', 'x'), e => { assert.ok(!e.message.includes(KEY32)); return true; });
    } finally { console.log = origLog; console.error = origErr; }
    assert.ok(![...s.logs, ...captured].some(l => l.includes(KEY32)));
    assert.ok(!s.tmdb.redact(`https://x/?api_key=${KEY32}&q=1`).includes(KEY32));
});

test('a manual match wins over the automatic one', async () => {
    const s = setup();
    s.tmdb.setManual('movie:The Matrix (1999)', 'movie', 999);
    const m = await s.tmdb.matchFor('movie:The Matrix (1999)', { type: 'movie', query: 'The Matrix', year: 1999 });
    assert.equal(m.tmdbId, 999);
    assert.equal(m.manual, true);
    assert.equal(s.calls.length, 0);
});

test('tv: episode names for the seasons in the library', async () => {
    const s = setup();
    await s.tmdb.fetchAll([{ matchKey: 'tv:Show', type: 'tv', query: 'Show', seasons: [1] }]);
    const meta = s.tmdb.metaFor('tv:Show');
    assert.equal(meta.seasons[0].episodes[0].name, 'Pilot');
});

test('testKey reports ok or a plain message', async () => {
    const s = setup();
    assert.equal((await s.tmdb.testKey(KEY32)).ok, true);
    const bad = setup({ handlers: { '/configuration': () => ({ ok: false, status: 401, headers: { get: () => null }, json: async () => ({}) }) } });
    const r = await bad.tmdb.testKey(KEY32);
    assert.equal(r.ok, false);
    assert.ok(!r.message.includes(KEY32));
});
