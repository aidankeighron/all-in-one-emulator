const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const b = require('../scripts/build-netd');

test('binary names and paths', () => {
    assert.strictEqual(b.binaryName('linux'), 'emu-netd');
    assert.strictEqual(b.binaryName('win32'), 'emu-netd.exe');
    assert.throws(() => b.binaryName('darwin'));
    assert.strictEqual(b.sourcePath('linux', '/r'), path.join('/r', 'target', 'release', 'emu-netd'));
    assert.strictEqual(b.destinationPath('win32', '/r'), path.join('/r', 'ui', 'bin', 'emu-netd.exe'));
    assert.deepStrictEqual(b.cargoArgs(), ['build', '--release', '-p', 'emu-netd']);
});

test('arguments are validated', () => {
    assert.deepStrictEqual(b.parseArgs([]), { platform: undefined });
    assert.deepStrictEqual(b.parseArgs(['--platform', 'windows']), { platform: 'win32' });
    assert.throws(() => b.parseArgs(['--bogus']));
    assert.throws(() => b.parseArgs(['--platform=mac']));
});

test('build runs cargo at the root and copies the binary into ui/bin', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-netd-'));
    try {
        fs.mkdirSync(path.join(root, 'crates', 'emu-netd'), { recursive: true });
        fs.writeFileSync(path.join(root, 'crates', 'emu-netd', 'Cargo.toml'), '');
        const calls = [];
        const run = (cmd, args, o) => {
            calls.push([cmd, args, o.cwd]);
            fs.mkdirSync(path.join(root, 'target', 'release'), { recursive: true });
            fs.writeFileSync(path.join(root, 'target', 'release', 'emu-netd'), 'x');
        };
        const r = b.build({ platform: 'linux', root, run });
        assert.deepStrictEqual(calls, [['cargo', ['build', '--release', '-p', 'emu-netd'], root]]);
        assert.ok(fs.statSync(r.destination).isFile());
        assert.throws(() => b.build({ platform: 'linux', root: os.tmpdir(), run }), /not found/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
