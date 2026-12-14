const test = require('node:test');
const assert = require('node:assert/strict');
const keys = require('../ui/lib/keys');
const { fakeProdKeys, fakeTitleKeys } = require('./keys-test-helpers');

test('a complete prod.keys passes, with the highest key generation', () => {
    const { text, values } = fakeProdKeys({ gens: 11 });
    const c = keys.checkProdKeys(text);
    assert.equal(c.ok, true);
    assert.equal(c.maxGeneration, 10);
    assert.equal(c.strictFormat, true);
    assert.deepEqual(c.missing, []);
    for (const v of values) assert.ok(!JSON.stringify(c).includes(v), 'no value in the result');
});

test('no header_key: incomplete, with the plain message', () => {
    const { text } = fakeProdKeys({ header: false });
    const c = keys.checkProdKeys(text);
    assert.equal(c.ok, false);
    assert.equal(c.problem, 'incomplete');
    assert.deepEqual(c.missing, ['header_key']);
    assert.equal(keys.messageFor(c), 'Your keys file looks incomplete (missing header key). Dump it again from your console.');
});

test('uppercase values are accepted but not strict; empty and non-key files are told apart', () => {
    const c = keys.checkProdKeys(fakeProdKeys({ upper: true }).text);
    assert.equal(c.ok, true);
    assert.equal(c.strictFormat, false);
    assert.equal(keys.checkProdKeys('').problem, 'empty');
    assert.equal(keys.checkProdKeys('hello world\nnothing here').problem, 'not-keys');
    assert.equal(keys.checkTitleKeys(fakeTitleKeys().text).ok, true);
    assert.equal(keys.checkTitleKeys('').ok, false);
});

test('checks never print a key value', () => {
    const logs = [];
    const orig = [console.log, console.error, console.warn];
    console.log = console.error = console.warn = (...a) => logs.push(a.join(' '));
    let all;
    try {
        const { text, values } = fakeProdKeys({ header: false });
        const t = fakeTitleKeys();
        all = JSON.stringify([keys.checkProdKeys(text), keys.checkTitleKeys(t.text), keys.messageFor(keys.checkProdKeys(text))]);
        for (const v of [...values, ...t.values]) { assert.ok(!all.includes(v)); assert.ok(!logs.join('\n').includes(v)); }
    } finally { [console.log, console.error, console.warn] = orig; }
});
