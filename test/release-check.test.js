const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rc = require('../scripts/release-check');

test('checkTag accepts a tag that matches package.json', () => {
    assert.strictEqual(rc.checkTag('v1.4.0', '1.4.0').ok, true);
});

test('checkTag rejects bad forms and mismatches with a plain message', () => {
    for (const tag of ['v1.4', '1.4.0', 'v1.4.0-beta.1', '', undefined]) {
        const r = rc.checkTag(tag, '1.4.0');
        assert.strictEqual(r.ok, false, String(tag));
        assert.ok(r.message.length > 10);
    }
    const mismatch = rc.checkTag('v1.4.1', '1.4.0');
    assert.strictEqual(mismatch.ok, false);
    assert.match(mismatch.message, /1\.4\.1/);
    assert.strictEqual(rc.checkTag('v1.4.0', '1.4.0-beta.1').ok, false);
});

test('isHigher compares numerically', () => {
    assert.strictEqual(rc.isHigher('1.10.0', '1.9.0'), true);
    assert.strictEqual(rc.isHigher('1.9.0', '1.10.0'), false);
    assert.strictEqual(rc.isHigher('1.4.0', '1.4.0'), false);
    assert.strictEqual(rc.isHigher('1.4.0', null), true);
    assert.strictEqual(rc.isHigher('bad', '1.0.0'), false);
});

test('daemonPresent looks for the platform binary name', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
    fs.mkdirSync(path.join(root, 'ui', 'bin'), { recursive: true });
    assert.strictEqual(rc.daemonPresent('win32', root), false);
    fs.writeFileSync(path.join(root, 'ui', 'bin', 'virtualpad-daemon.exe'), 'x');
    assert.strictEqual(rc.daemonPresent('win32', root), true);
    assert.strictEqual(rc.daemonPresent('linux', root), false);
    fs.writeFileSync(path.join(root, 'ui', 'bin', 'virtualpad-daemon'), 'x');
    assert.strictEqual(rc.daemonPresent('linux', root), true);
    fs.rmSync(root, { recursive: true, force: true });
});

test('run returns 1 on tag mismatch and 0 on match', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '2.0.0' }));
    const log = console.log, err = console.error;
    console.log = console.error = () => {};
    try {
        assert.strictEqual(rc.run(['--tag', 'v9.9.9'], root), 1);
        assert.strictEqual(rc.run(['--tag', 'v2.0.0'], root), 0);
        assert.strictEqual(rc.run(['--tag', 'v2.0.0', '--latest', '2.0.0'], root), 1);
    } finally { console.log = log; console.error = err; fs.rmSync(root, { recursive: true, force: true }); }
});

test('netdPresent looks for the device network helper per platform; run() asks for it', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-netd-'));
    fs.mkdirSync(path.join(root, 'ui', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.0.0' }));
    assert.strictEqual(rc.netdPresent('linux', root), false);
    fs.writeFileSync(path.join(root, 'ui', 'bin', 'virtualpad-daemon'), 'x');
    const errs = [];
    const orig = console.error; console.error = m => errs.push(m);
    try {
        assert.strictEqual(rc.run(['--platform', 'linux'], root), 1);
        assert.ok(errs.some(m => /device network helper is missing/.test(m)));
        fs.writeFileSync(path.join(root, 'ui', 'bin', 'emu-netd'), 'x');
        assert.strictEqual(rc.run(['--platform', 'linux'], root), 0);
    } finally { console.error = orig; }
    fs.writeFileSync(path.join(root, 'ui', 'bin', 'emu-netd.exe'), 'x');
    assert.strictEqual(rc.netdPresent('win32', root), true);
});
