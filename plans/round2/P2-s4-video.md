# P2 S4 video compatibility pipeline (steps 1-5)

Design record: [`plans/console-platform/S4-video-compat-pipeline.md`](../console-platform/S4-video-compat-pipeline.md)
(read its Purpose, Decisions and Data shapes; this file is the build order with the corrections from
[README.md](README.md) applied). Commit when step 5 is done: `S4: probe, play plans, remux/transcode fallback, subtitles`.

Owner rules that apply: **no 1080p conversion, nothing changes resolution**; background jobs pause while an emulator
runs; never commit binaries or media (tests generate clips in temp folders at run time).

## New files

```
ui/lib/video/ffmpeg.js      find ffmpeg/ffprobe, version, tested H.264 encoders, filters
ui/lib/video/probe.js       ffprobe -> ProbeResult, cached per content key
ui/lib/video/plan.js        pure planPlayback(probe, caps, prefs) -> PlayPlan
ui/lib/video/stream.js      [opus] live remux/transcode to fragmented MP4, seek, kill on disconnect
ui/lib/video/subs.js        text subtitles -> WebVTT, cached; pure shiftVtt()
ui/lib/video/jobs.js        one-at-a-time background queue, frozen while an emulator runs
ui/lib/video/routes.js      createVideoRoutes({...}).handle(route, url, req, res) -> Promise<boolean>
ui/lib/video/cache.js       cacheDirFor(contentKey) helper (see "Cache folder names")
test/video-fixtures.js      helper (not a test file): findFfmpeg(), makeClip({...}) in a temp dir; never committed media
test/video-ffmpeg.test.js, test/video-probe.test.js, test/video-plan.test.js, test/video-stream.test.js,
test/video-subs.test.js, test/video-jobs.test.js, test/video-routes.test.js
```

Changed: `ui/server.js` (wire routes, one line in the `/api/` chain), `ui/index.html` (caps report at start-up).
Do **not** touch `ui/lib/procs.js` or `ui/lib/runner.js` (reuse their exports only).

## Cache folder names

`contentKey` looks like `q1:<64 hex>`; `:` is not allowed in Windows folder names. `cache.js`:
`cacheDirFor(base, contentKey) = path.join(base, contentKey.replace(/[^A-Za-z0-9_-]/g, '-'))` with
`base = <configDir>/media-cache` (`path.join(path.dirname(config.configFile), 'media-cache')`). Files inside:
`probe.json`, `plan.json` (`{ schemaVersion: 1, downgrade: 'remux' | 'transcode' | null }`), `sub-<n>.vtt`.
All JSON written with `jsonstore.writeJsonAtomic`, read with `jsonstore.readVersioned(file, 1)`.

## Data shapes (from S4, with additions marked +)

```ts
type ProbeResult = { schemaVersion: 1; contentKey: string; container: 'mp4'|'mkv'|'webm'|'avi'|'mpegts'|'other';
  formatName: string /* + raw ffprobe format_name */; durationSec: number;
  video: { index; codec; profile?; pixFmt?; width; height; hdr: boolean; bitDepth?: number /* + */ }[];
  audio: { index; codec; channels; language?; title?; default: boolean }[];
  subs:  { index; codec; language?; title?; forced: boolean; text: boolean }[];
  sidecarSubs: { file: string /* absolute */; language?: string }[] };
type PlaybackCaps = { video: Record<string, boolean>; audio: Record<string, boolean>;
  containers: { mp4: boolean; webm: boolean; mkv: boolean } };
type PlayPrefs = { audioIndex?: number; subtitle?: number | null /* n in subtitleTracks */; burnIn?: boolean;
  downgrade?: 'remux' | 'transcode' | null; encoders: string[]; filters?: string[] };
type PlayPlan = { schemaVersion: 1; mode: 'direct' | 'remux' | 'transcode' | 'unavailable' /* + */;
  url: string; audioIndex: number; subtitleTracks: { n: number; label: string; url: string; burnIn?: boolean }[];
  encoder?: string; reason: string; durationSec: number /* + */; seekable: 'native' | 'restart' /* + */;
  warnings: string[] /* + e.g. 'Software encoding a 4K file may not keep up', 'HDR: may look washed out' */;
  audioTracks: { index: number; label: string }[] /* + for the X menu */ };
type VideoJob = { id: string; kind: 'probe' | 'subs' | 'phone-copy'; contentKey: string;
  state: 'queued' | 'running' | 'paused' | 'done' | 'failed'; progress: number; message?: string };
```

ffprobe -> codec names used everywhere (caps keys are the same strings): video `h264 hevc vp9 av1 mpeg2video vc1 mpeg4`;
audio `aac opus vorbis mp3 flac ac3 eac3 dts truehd`; container from `format_name`: contains `mp4`/`mov` -> `mp4`,
`matroska` -> `mkv` unless every stream is VP8/VP9/AV1/Opus/Vorbis (then `webm`), `mpegts` -> `mpegts`, `avi` -> `avi`.

## Steps

### Step 1 [sonnet] `ffmpeg.js` detection + `probe.js` + tests

Before: read `plans/console-platform/research.md` R-FFMPEG if present (search folders, minimum version); else use the
fallback in [R1-research.md](R1-research.md).

`createFfmpeg({ platform = process.platform, env = process.env, toolsDir, getOverrideDir = () => null,
execFileImpl = child_process.execFile, existsImpl = fs.existsSync })` returns:
- `find({ force } = {})` -> `{ ffmpeg, ffprobe, version, source: 'config' | 'tools' | 'path' | 'known' } | null`, cached
  until `force`. Order: `getOverrideDir()` (config, for P4's "Locate"), `toolsDir` (`<configDir>/tools/ffmpeg`, any
  `**/bin/` one or two levels down, because zips unpack to `<top>/bin/`), each `PATH` entry, known folders
  (Linux `/usr/bin /usr/local/bin /snap/bin`; Windows list from R-FFMPEG, `%VAR%` expanded with
  `platform.js` `expandEnv`). Binary names get `.exe` on Windows. A candidate counts only when both binaries exist and
  `ffmpeg -hide_banner -version` answers within 5 s; parse `ffmpeg version (\S+)`.
- `encoders()` -> tested H.264 encoders in preference order. Candidates: `h264_nvenc`, `h264_qsv`, `h264_amf`
  (Windows only), `h264_vaapi` (Linux only, with `-vaapi_device /dev/dri/renderD128 -vf format=nv12,hwupload`),
  `libx264`, `libopenh264`. Keep those listed by `ffmpeg -hide_banner -encoders` **and** passing a 1-frame encode:
  `ffmpeg -hide_banner -loglevel error -f lavfi -i color=c=black:s=256x144:d=0.1 -frames:v 1 -c:v <enc> -f null -`
  (10 s timeout each). Cached for the process; `find({ force: true })` clears it.
- `filters()` -> set of names from `ffmpeg -hide_banner -filters` (used for `zscale`, `tonemap`, `overlay`).

`probe.js`: `createProber({ ffmpeg, cacheBase })` -> `probe(abs, contentKey, { force })`: runs
`ffprobe -v error -show_streams -show_format -of json <abs>` (30 s timeout), normalises to `ProbeResult`
(`hdr` from `color_transfer` `smpte2084`/`arib-std-b67` per R-HDR; `bitDepth` from `pix_fmt` containing `10`/`12`;
`default`/`forced` from `disposition`; `text` true for `subrip ass ssa mov_text webvtt text`), finds sidecar subtitles
next to the file (same base name, `.srt .ass .ssa .vtt`, optional language `Name.en.srt`), writes `probe.json`, and
returns the cached result next time unless `force`. Throws `{ code: 'no_ffmpeg' }` when `ffmpeg.find()` is null.

Tests (`test/video-fixtures.js` exports `ffmpegOrSkip(t)` that calls `t.skip('ffmpeg not found: install ffmpeg to run
video tests')` and returns null, plus `makeClip(dir, { seconds = 2, video = 'libx264', audio = 'ac3', container = 'mkv',
srt = true })` that writes a tiny SRT and runs
`ffmpeg -f lavfi -i testsrc=size=320x240:rate=25 -f lavfi -i sine=frequency=440 [-i subs.srt] -t <s> -c:v <video> -g 25
-c:a <audio> [-c:s srt] -map ... out.<ext>`):
- `video-ffmpeg.test.js`: injected `execFileImpl`/`existsImpl`: order config > tools > PATH > known; `.exe` on win32;
  a missing ffprobe disqualifies a folder; encoders keep only those passing the test encode (fake exec). One real check
  when ffmpeg exists: `find()` returns a version and `encoders()` includes `libx264` or is an array (container: libx264).
- `video-probe.test.js`: generated 2 s MKV with H.264 + AC-3 + SRT -> `container: 'mkv'`, video `h264`, audio `ac3`
  with `channels >= 1` (the `sine` source is mono), one text sub, duration about 2; a sidecar `clip.en.srt` is listed with language `en`; second call reads
  the cache (spy on exec: not called).

### Step 2 [sonnet] `plan.js` (pure) + table tests

`planPlayback(probe, caps, prefs)`; `itemId` is not known here, so URLs are relative templates the routes fill:
`url` = `file` | `stream`, routes turn them into `/api/media/<id>/file` or `/api/media/<id>/stream?...`.
Rules (first match wins):
1. `!probe` -> `unavailable` with reason "ffmpeg is needed to check this file (Settings -> Movies)", unless the
   extension is `mp4`/`m4v`/`webm`, then `direct` with reason "not checked (no ffmpeg)". (Routes pass `{ ext }` in prefs.)
2. Chosen audio = `prefs.audioIndex` else the `default` one else the first. Chosen subtitle = `prefs.subtitle`.
3. Image subtitle chosen with `burnIn` -> `transcode` (burn-in). Image subtitle without `burnIn` -> listed with
   `burnIn: true` label "(burned in, slower)", not selected.
4. Video codec not playable (`!caps.video[codec]`, or `h264` with `bitDepth >= 10`) -> `transcode`.
5. Container not playable (`mkv` without `caps.containers.mkv`, `avi`, `mpegts`, `other`) or chosen audio not playable
   (`ac3 eac3 dts truehd` are always false, whatever caps say) -> `remux`.
6. Else `direct`.
7. `prefs.downgrade` raises the mode to at least that step (`direct < remux < transcode`).
8. `transcode` with `prefs.encoders` empty -> `unavailable`, reason "No H.264 encoder in this ffmpeg build".
   `encoder = prefs.encoders[0]`; if it is `libx264`/`libopenh264` and width > 1920 add warning
   "Software encoding a 4K file may not keep up". `hdr` in transcode: add tone-map (step 3) when `filters` has `zscale`
   and `tonemap`, else warning "HDR: may look washed out".
9. `seekable` = `native` for direct, `restart` otherwise. `subtitleTracks`: embedded text subs then sidecars,
   `n` = 0..k, label from language/title ("English", "English (forced)", "Track 3"), `url` template `subs/<n>.vtt`.

`test/video-plan.test.js` (no ffmpeg): MP4 H.264/AAC -> direct; MKV H.264/AC-3 -> remux; MKV H.264/AAC with
`caps.containers.mkv` true -> direct, false -> remux; MKV HEVC with `caps.video.hevc` true -> direct (or remux if AC-3),
false -> transcode; MPEG-2 -> transcode; H.264 10-bit -> transcode; PGS chosen with burnIn -> transcode, without -> not
selected; `downgrade: 'remux'` turns direct into remux; transcode with no encoders -> unavailable; 4K + libx264 ->
warning; `!probe` with `.mkv` -> unavailable, with `.mp4` -> direct.

### Step 3 [opus] `stream.js`

Hand to Opus with: this section, S4 decision 3, `ui/lib/runner.js` `forceKill`, `ui/lib/procs.js`, R-HDR result,
test helper from step 1. Reply about 12 lines.

`createStreamer({ ffmpeg, spawnImpl = child_process.spawn, platform = process.platform, log })` ->
- `startFor({ abs, probe, plan, startSec })` -> `Promise<number>`: the real start time of a stream asked to start at
  `startSec`. Transcode: exactly `startSec` (accurate seek). Remux (`-c:v copy`): the video keyframe at or before
  `startSec` (ffprobe `-read_intervals`/`-skip_frame nokey` or equivalent). Pure enough to test.
- `serve(req, res, { key, abs, probe, plan, startSec })`: spawns ffmpeg `-ss <start> -i <abs> -map 0:<v> -map 0:<a>`
  with: remux `-c:v copy`; transcode `-c:v <encoder>` (same resolution, no `scale`; `-pix_fmt yuv420p`; libx264
  `-preset veryfast -crf 20`; hardware encoders their equivalent quality setting; tone-map chain when the plan says so;
  burn-in `-filter_complex [0:v][0:<subIndex>]overlay`); audio `-c:a copy` when already AAC/Opus-in-MP4 compatible, else
  `-c:a aac -b:a 192k -ac 2` (or `-ac 6 -b:a 384k` when the source has 6+ channels); `-sn -dn`;
  `-movflags frag_keyframe+empty_moov+default_base_moof -f mp4 pipe:1`. Response 200, `Content-Type: video/mp4`,
  `Cache-Control: no-store`, no `Content-Length`. Video timestamps start at 0 (the player adds the start offset).
- One live stream per `key` (content key): a new `serve` for the same key kills the old process first.
- Kill on `res` `close` or `req` `aborted`: Linux `SIGKILL` to the child; Windows `taskkill /PID <pid> /T /F` (same as
  `runner.forceKill`). Also on server exit (`process.on('exit')`) kill all. No orphan processes.
- `active()` -> list of `{ key, pid, startedAt }` (for tests and Fix-it).

`test/video-stream.test.js` (skip without ffmpeg): from a generated 6 s MKV (H.264 GOP 25 at 25 fps + AC-3) serve
remux on a throwaway `http.createServer`; save the body, `ffprobe` shows `mov,mp4` with AAC audio and H.264 video at
320x240 (resolution unchanged); `startFor` with 3.3 s returns 3.0 (keyframe) in remux and 3.3 in transcode; a stream
from `start=3` lasts about 3 s; aborting the client request ends the ffmpeg process within 2 s (poll `process.kill(pid, 0)`);
a second `serve` for the same key kills the first. Transcode with `libx264` gives H.264 at the source resolution.

### Step 4 [sonnet] `subs.js` and `jobs.js`

`subs.js`: `createSubs({ ffmpeg, cacheBase })` -> `vttFor({ abs, probe, contentKey, n })`: track `n` of the plan's
order (embedded text subs, then sidecars) to `sub-<n>.vtt` with `ffmpeg -i <src> -map 0:<index> -f webvtt <out>`
(sidecar: `-i <file>`; retry once with `-sub_charenc CP1252` if the first run fails), cached. Pure
`shiftVtt(text, sec)`: adds `sec` (may be negative) to every cue time, drops cues that end before 0, clamps starts at 0,
keeps the header. ASS styling is lost (S4 decision 4).

`jobs.js`: `createJobQueue({ isBusy, freeze = procs.freeze, tree = procs.tree, setPriority = os.setPriority,
pollMs = 2000, now = Date.now, log })` -> `add({ kind, contentKey, run })` (dedupe by `kind+contentKey`), `list()`,
`cancel(id)`, `stop()`. `run(ctx)` returns a promise; `ctx.spawn(cmd, args)` spawns through the queue so it knows the
pid (sets priority 10, ignore errors). Rules: one job at a time; when `isBusy()` a queued job does not start and a
running job's process tree is frozen (`freeze(tree(pid), true)`, state `paused`); when not busy it is continued
(`freeze(..., false)`, state `running`). Poll with `setInterval(...).unref()`. Failed jobs keep `message`.
Round 2 kinds: `probe`, `subs` (`phone-copy` reserved for Round 4).

Tests: `video-subs.test.js` (shiftVtt pure cases; with ffmpeg: SRT track from the generated MKV becomes VTT containing
the cue text; sidecar works). `video-jobs.test.js` (fake run/spawn, injected `isBusy`, `freeze`, `tree`): a queued job
waits while busy; a running job is frozen then continued (freeze called with true then false); never two running;
dedupe; failure recorded.

### Step 5 [sonnet] routes, server wiring, renderer caps; commit

`routes.js`: `createVideoRoutes({ resolve, ffmpeg, prober, streamer, subs, jobs, cacheBase, serveFile, log })`.
`resolve(id)` -> `Promise<{ abs, contentKey, title } | null>`. Routes (ids match `\w+`; all under the existing
`allowed(req)` check in server.js):

| Route | Answer |
|---|---|
| `POST /api/video/caps` `{ caps }` | stores the renderer's `PlaybackCaps` in memory; `{ ok: true }` |
| `GET /api/video/status` | `{ ffmpeg: { found, version, source, path }, encoders, capsReported }` |
| `GET /api/video/jobs` | `{ jobs }` |
| `GET /api/media/:id/play?audio=&sub=&burn=` | `PlayPlan` with real URLs, `durationSec`, `audioTracks`, `subtitleTracks` (probe inline if not cached; reads `plan.json` downgrade) |
| `GET /api/media/:id/file` | `serveFile(req, res, abs, mime)`; mime by extension: mp4/m4v `video/mp4`, webm `video/webm`, mkv `video/x-matroska`, mov `video/quicktime`, else `application/octet-stream` |
| `GET /api/media/:id/stream-start?start=&audio=&sub=&burn=` | `{ startSec }` from `streamer.startFor` |
| `GET /api/media/:id/stream?start=&audio=&sub=&burn=` | `streamer.serve(...)` (start must come from `stream-start`) |
| `GET /api/media/:id/subs/:n.vtt?shift=` | `text/vtt; charset=utf-8`, `shiftVtt(vttFor(...), shift)` |
| `POST /api/media/:id/playback-error` `{ mode }` | downgrade one step from `mode`, write `plan.json`, answer the new `PlayPlan` |

404 `{ error: 'not_found' }` when `resolve` is null; 503 `{ error: 'no_ffmpeg', message }` for stream/subs without
ffmpeg. Exported `enqueueFor(records)` queues `probe` (then `subs` for text tracks) for media records without a
cached probe; wired by P3 step 1.

`ui/server.js`: build `ffmpeg`, `prober`, `streamer`, `subs`, `jobs` (`isBusy: () => isGameRunning()`), and
`videoRoutes` near the importer block; `resolve = async id => { const r = items.get(id); if (!r || r.root !== 'media')
return null; ... }` (absolute path = `path.join(config.getMediaDir(), ...r.path.split('/'))`; content key via
`items.ensureContentKey` once P3 step 1 adds it; until then `r.contentKey`). In the `/api/` chain, before the final 404:
`if (url.pathname.startsWith('/api/media/') || url.pathname.startsWith('/api/video/')) { if (await videoRoutes.handle(route, url, req, res)) return; }`.
`toolsDir = path.join(path.dirname(config.configFile), 'tools', 'ffmpeg')`.

`ui/index.html`: after start-up (not in the pause window), compute `PlaybackCaps` with a hidden `<video>`:
`canPlayType` for h264 `video/mp4; codecs="avc1.640028"`, hevc `video/mp4; codecs="hvc1.1.6.L120.90"`, vp9
`video/webm; codecs="vp9"`, av1 `video/mp4; codecs="av01.0.08M.08"`, aac `audio/mp4; codecs="mp4a.40.2"`, opus
`audio/webm; codecs="opus"`, mp3 `audio/mpeg`, flac `audio/flac`, vorbis `audio/webm; codecs="vorbis"`; containers
mp4 true, webm `video/webm`, mkv `video/x-matroska`. `'probably'` or `'maybe'` = true. `ac3 eac3 dts truehd` sent as
false. POST to `/api/video/caps` (ignore errors).

`test/video-routes.test.js`: fake `resolve` pointing at generated clips (skip the ffmpeg parts without ffmpeg):
unknown id 404; `/file` answers 206 to `Range: bytes=0-99`; `/play` for an MP4 H.264/AAC with caps reported -> direct
and `url` `/api/media/<id>/file`; for an MKV AC-3 -> remux; `playback-error` from direct -> remux and the next `/play`
says remux (plan.json written); `/subs/0.vtt?shift=-1` returns `WEBVTT` with shifted times; POST without localhost
`Origin` is refused when going through the real server (one check via `require('../ui/server')`, setting
`MEDIA_DIR`, `ROMS_DIR`, `HOME`, `XDG_CONFIG_HOME`, `APPDATA` to temp folders like `test/server-items.test.js`).

Then: `npm test` (all green or only skips), update `plans/console-platform/S4-video-compat-pipeline.md` (Status:
built; an "As built" section with deviations and the README "Corrections" rows for S4), tick
`plans/console-platform/HANDOFF.md` Round 2 S4 line and [HANDOFF.md](HANDOFF.md), commit
`S4: probe, play plans, remux/transcode fallback, subtitles`.

## Acceptance (all in the container unless marked owner)

- `test/video-plan.test.js` passes without ffmpeg.
- With ffmpeg: probe reads the generated MKV (AC-3 + SRT); remux output is fMP4 with AAC at unchanged resolution; offset
  start works; closing the request ends ffmpeg within 2 s; jobs freeze/continue while `isBusy()`; never two jobs.
- `npm test` green.
- Owner: a DTS MKV plays with sound in Electron; seeking in remux mode; starting a game pauses a running subtitle job;
  hardware encoder used on a GPU machine; HDR file looks right or shows the warning.
