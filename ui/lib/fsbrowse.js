// Lists folders for the controller-operated folder browser. Directories only; never reads file contents.
const fs = require('fs');
const os = require('os');
const path = require('path');

function shortcuts({ platform = process.platform, home = os.homedir(), user = os.userInfo().username, exists = fs.existsSync } = {}) {
    const out = [];
    const add = (name, p) => { if (p && exists(p) && !out.some(o => o.path === p)) out.push({ name, path: p }); };
    add('Home', home);
    add('Downloads', path.join(home, 'Downloads'));
    add('Videos', path.join(home, 'Videos'));
    add('Documents', path.join(home, 'Documents'));
    if (platform === 'win32') {
        for (let c = 67; c <= 90; c++) add(`Drive ${String.fromCharCode(c)}:`, `${String.fromCharCode(c)}:\\`);
    } else {
        for (const base of [`/media/${user}`, `/run/media/${user}`, '/mnt']) {
            let names = [];
            try { names = fs.readdirSync(base, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch { /* not there */ }
            for (const n of names) add(`USB / drive: ${n}`, path.join(base, n));
        }
    }
    return out;
}

// -> { path, parent, entries: [{name, path}] } ; path '' lists the shortcuts.
// `roots` limits how far up the browser may go ('..' above a root is refused); null means anywhere.
function list(dir, { roots = null, showHidden = false } = {}) {
    if (!dir) return { path: '', parent: null, entries: shortcuts() };
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw Object.assign(new Error('path must be absolute'), { code: 'invalid' });
    const resolved = path.resolve(dir);
    if (roots && !roots.some(r => resolved === r || resolved.startsWith(r + path.sep))) {
        throw Object.assign(new Error('outside the allowed folders'), { code: 'forbidden' });
    }
    let dirents;
    try { dirents = fs.readdirSync(resolved, { withFileTypes: true }); }
    catch (err) { throw Object.assign(new Error(`cannot open: ${err.code || err.message}`), { code: 'unreadable' }); }
    const entries = dirents
        .filter(e => (e.isDirectory() || (e.isSymbolicLink() && isDir(path.join(resolved, e.name)))) && (showHidden || !e.name.startsWith('.')))
        .map(e => ({ name: e.name, path: path.join(resolved, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
    const up = path.dirname(resolved);
    const atRoot = up === resolved || (roots && !roots.some(r => up === r || up.startsWith(r + path.sep)));
    return { path: resolved, parent: atRoot ? '' : up, entries };
}
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }

module.exports = { list, shortcuts };
