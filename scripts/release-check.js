// Cheap release checks used by the release workflow (no tests run there; the owner runs `npm test` by hand).
//   node scripts/release-check.js --tag v1.4.0 [--latest 1.3.1] [--platform win32|linux]
// Exit 0 when everything passes, 1 with a plain message otherwise.
const fs = require('fs');
const path = require('path');

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

function parse(version) {
    const m = VERSION_RE.exec(String(version || '').trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// compare two x.y.z strings numerically: -1, 0, 1 (null when either is not x.y.z)
function compare(a, b) {
    const pa = parse(a), pb = parse(b);
    if (!pa || !pb) return null;
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    return 0;
}

function isHigher(version, latestPublished) {
    if (latestPublished === undefined || latestPublished === null || latestPublished === '') return parse(version) !== null;
    return compare(version, latestPublished) === 1;
}

// tag must be v<x.y.z> and equal package.json's version
function checkTag(tag, pkgVersion) {
    const t = String(tag || '').trim();
    if (!/^v\d+\.\d+\.\d+$/.test(t)) {
        return { ok: false, message: `The tag "${t}" is not in the form v<major>.<minor>.<patch> (for example v1.4.0). Pre-release tags are not supported.` };
    }
    if (!parse(pkgVersion)) {
        return { ok: false, message: `package.json version "${pkgVersion}" is not in the form major.minor.patch.` };
    }
    if (t.slice(1) !== pkgVersion) {
        return { ok: false, message: `The tag ${t} does not match package.json version ${pkgVersion}. Raise the version, commit, then tag again.` };
    }
    return { ok: true, message: `Tag ${t} matches package.json ${pkgVersion}.` };
}

function daemonPath(platform, root) {
    return path.join(root, 'ui', 'bin', platform === 'win32' ? 'virtualpad-daemon.exe' : 'virtualpad-daemon');
}

function netdPath(platform, root) {
    return path.join(root, 'ui', 'bin', platform === 'win32' ? 'emu-netd.exe' : 'emu-netd');
}
function netdPresent(platform, root = path.resolve(__dirname, '..')) {
    try { return fs.statSync(netdPath(platform, root)).isFile(); } catch { return false; }
}

function daemonPresent(platform, root = path.resolve(__dirname, '..')) {
    try { return fs.statSync(daemonPath(platform, root)).isFile(); } catch { return false; }
}

function arg(argv, name) {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
}

function run(argv = process.argv.slice(2), root = path.resolve(__dirname, '..')) {
    const problems = [];
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const tag = arg(argv, '--tag');
    if (tag !== undefined) {
        const r = checkTag(tag, pkg.version);
        if (r.ok) console.log(r.message); else problems.push(r.message);
    }
    const latest = arg(argv, '--latest');
    if (latest) {
        if (!isHigher(pkg.version, latest)) problems.push(`Version ${pkg.version} is not higher than the latest published Release ${latest}.`);
    }
    const platform = arg(argv, '--platform');
    if (platform && !daemonPresent(platform, root)) {
        problems.push(`The controller daemon is missing (${path.relative(root, daemonPath(platform, root))}). Run npm run build:daemon first.`);
    }
    if (platform && !netdPresent(platform, root)) {
        problems.push(`The device network helper is missing (${path.relative(root, netdPath(platform, root))}). Run npm run build:netd first.`);
    }
    problems.forEach(p => console.error(p));
    return problems.length ? 1 : 0;
}

if (require.main === module) process.exit(run());

module.exports = { parse, compare, isHigher, checkTag, daemonPath, daemonPresent, netdPath, netdPresent, run };
