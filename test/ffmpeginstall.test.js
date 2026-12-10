const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const yazl = require('yazl');
const { installFfmpeg } = require('../ui/lib/video/ffmpeginstall');
const { createFfmpeg } = require('../ui/lib/video/ffmpeg');
const manifest = require('../emulators.json');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ffi-'));
function makeZip(file, names) {
    return new Promise((resolve, reject) => {
        const z = new yazl.ZipFile();
        for (const n of names) z.addBuffer(Buffer.from('fake exe'), n);
        z.end();
        z.outputStream.pipe(fs.createWriteStream(file)).on('close', resolve).on('error', reject);
    });
}

test('installs from a release API and a zip, and the finder then sees it', async () => {
    const dir = tmp();
    const zip = path.join(dir, 'src.zip');
    await makeZip(zip, ['ffmpeg-x/bin/ffmpeg.exe', 'ffmpeg-x/bin/ffprobe.exe']);
    const bytes = fs.readFileSync(zip);
    const fetchImpl = async url => {
        if (String(url).includes('api.github.com')) return { ok: true, status: 200, json: async () => ({ tag_name: 'latest', assets: [{ name: 'ffmpeg-master-latest-win64-gpl.zip', browser_download_url: 'https://example.test/ffmpeg.zip' }] }) };
        return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
    };
    const toolsDir = path.join(dir, 'tools', 'ffmpeg');
    const lines = [];
    const code = await installFfmpeg({ tool: manifest.tools.ffmpeg, toolsDir, fetchImpl, onLine: l => lines.push(l), platform: 'win32' });
    assert.equal(code, 0, lines.join('\n'));
    const { hasBoth } = require('../ui/lib/video/ffmpeginstall');
    assert.ok(hasBoth(toolsDir), 'ffmpeg.exe and ffprobe.exe are under tools/ffmpeg/**/bin');
    if (process.platform === 'win32') {   // the finder uses Windows path rules, so only check it on Windows
        const f = createFfmpeg({ platform: 'win32', env: { PATH: '' }, toolsDir, execFileImpl: (file, a, o, cb) => cb(null, 'ffmpeg version 7.0', ''), existsImpl: fs.existsSync });
        assert.equal((await f.find()).source, 'tools');
    }
    assert.ok(!fs.existsSync(`${toolsDir}.new`));
});

test('a zip without ffprobe.exe fails and leaves nothing behind', async () => {
    const dir = tmp();
    const zip = path.join(dir, 'bad.zip');
    await makeZip(zip, ['ffmpeg-x/bin/ffmpeg.exe']);
    const toolsDir = path.join(dir, 'tools', 'ffmpeg');
    const lines = [];
    const code = await installFfmpeg({ tool: manifest.tools.ffmpeg, toolsDir, override: zip, onLine: l => lines.push(l), platform: 'win32' });
    assert.equal(code, 1);
    assert.match(lines.join('\n'), /ffprobe\.exe/);
    assert.ok(!fs.existsSync(toolsDir));
    assert.ok(!fs.existsSync(`${toolsDir}.new`));
    assert.ok(!fs.existsSync(path.join(dir, 'tools', '.ffmpeg-download.zip')));
});

test('off Windows it is a manual install with the hint', async () => {
    await assert.rejects(() => installFfmpeg({ tool: manifest.tools.ffmpeg, toolsDir: path.join(tmp(), 'x'), platform: 'linux' }), e => e.code === 'manual' && /apt|dnf/.test(e.message));
});
