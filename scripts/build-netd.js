'use strict';

// Builds the emu-netd sidecar (crates/emu-netd) in release mode and copies it to ui/bin/, like build-daemon.js.
// `node scripts/build-netd.js [--platform linux|win32]`. Packaging into the installers is S11 slice 3.

const path = require('path');
const fs = require('fs');
const childProcess = require('child_process');

const ROOT = path.resolve(__dirname, '..');

function binaryName(platform = process.platform) {
    if (platform === 'win32' || platform === 'windows') return 'emu-netd.exe';
    if (platform === 'linux') return 'emu-netd';
    throw new Error(`Unsupported platform "${platform}". Only Linux and Windows are supported.`);
}
const sourcePath = (platform, root = ROOT) => path.join(root, 'target', 'release', binaryName(platform));
const destinationPath = (platform, root = ROOT) => path.join(root, 'ui', 'bin', binaryName(platform));
const cargoArgs = () => ['build', '--release', '-p', 'emu-netd'];

function parseArgs(argv) {
    let platform;
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--platform') platform = argv[++i];
        else if (a.startsWith('--platform=')) platform = a.slice(11);
        else throw new Error(`Unknown argument "${a}". Supported: --platform <linux|win32>.`);
    }
    if (platform !== undefined) binaryName(platform); // validates
    return { platform: platform === 'windows' ? 'win32' : platform };
}

function build({ platform = process.platform, root = ROOT, run = (cmd, args, o) => childProcess.execFileSync(cmd, args, o) } = {}) {
    if (!fs.existsSync(path.join(root, 'crates', 'emu-netd', 'Cargo.toml'))) throw new Error('crates/emu-netd not found.');
    run('cargo', cargoArgs(), { cwd: root, stdio: 'inherit' });
    const src = sourcePath(platform, root);
    if (!fs.statSync(src).isFile()) throw new Error(`Cargo build finished but ${src} is missing.`);
    const dest = destinationPath(platform, root);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    if (platform === 'linux') fs.chmodSync(dest, 0o755);
    return { source: src, destination: dest };
}

if (require.main === module) {
    try {
        const r = build(parseArgs(process.argv.slice(2)));
        console.log(`Built ${r.destination}`);
    } catch (e) {
        console.error(`emu-netd build failed: ${e.message}`);
        process.exitCode = 1;
    }
}

module.exports = { binaryName, sourcePath, destinationPath, cargoArgs, parseArgs, build };
