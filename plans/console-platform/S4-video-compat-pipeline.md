# S4 Video compatibility pipeline (minimal)

Status: built 2026-12-10 (Round 2). Round 2 (before S3). Builder: [sonnet]; ffmpeg seek/stream edge cases [opus] review.
Depends on: S0. Needed by: S3, S8, S9 (phone-ready copies), S12.

## Purpose

Make every movie the owner has play, at its **original quality**, with as little work as possible: probe each file,
play it directly when the player can, otherwise remux (change the container, convert audio if needed) or, only when the
video itself cannot be decoded, transcode. Extract subtitles to WebVTT. Any background job pauses while an emulator
runs.

**Not in scope: converting movies to 1080p.** The owner paused that idea (see README deferred items). No job in S4
changes resolution.

## Current state

Nothing video related exists. `ui/lib/procs.js` and `server.js` `isGameRunning()` tell whether an emulator is up.
`ui/lib/serve.js` serves files with Range.

## Decisions

1. **ffmpeg / ffprobe source**: use a system copy when found (`PATH`, then known install folders). On Windows offer a
   one-click download in the S11 setup flow from a source list kept in config (same pattern as
   `emulators.json` `windows.release`), never bundled in the repo or release. Which build (LGPL vs GPL, vendor) is
   research item R-FFMPEG.
2. **Probe once per content key**, cache result in `<configDir>/media-cache/<contentKey>/probe.json`.
3. **Play plan** decided on the server from the probe plus the renderer's reported abilities (the page sends
   `MediaSource.isTypeSupported` / `MediaCapabilities` answers for H.264, HEVC, VP9, AV1, AAC, Opus, AC-3, E-AC-3 once at
   start; Electron's HEVC support depends on the GPU and is not assumed):
   - `direct`: container and all chosen streams playable -> `/api/media/<id>/file`.
   - `remux`: video playable, container or audio not (MKV with AC-3/DTS/TrueHD) -> live `ffmpeg -c:v copy` + audio to
     AAC (stereo or 5.1), output fragmented MP4 over HTTP. Seek = restart ffmpeg with `-ss` at the nearest keyframe;
     the player shows the absolute time using the start offset.
   - `transcode`: video not decodable (MPEG-2, VC-1, HEVC without GPU support, 10-bit H.264) -> H.264 at the **same
     resolution**, hardware encoder when available (NVENC, QSV, VAAPI; AMF on Windows), software `libx264` otherwise.
     Warn on screen when software encoding a 4K file (it may not keep up). HDR sources: tone-map to SDR is research
     item R-HDR; until then show "may look washed out".
   - The renderer reports a playback `error` -> server downgrades the plan one step (direct -> remux -> transcode) and
     remembers it for that content key.
4. **Subtitles**: text tracks (SubRip, ASS/SSA, mov_text, WebVTT) and sidecar files -> WebVTT files cached per content
   key (ASS styling is lost; noted on screen). Image tracks (PGS, VobSub) only by burn-in, which forces `transcode`;
   offered but not default.
5. **Background jobs** (probe, subtitle extraction, and S9's "make phone-ready copy"): one queue, one job at a time,
   `nice`/low priority, **paused while `isGameRunning()`** and resumed after. Live remux/transcode for a movie being
   watched is not a background job and is not paused (no game runs while watching on this device).
6. **Phone-ready copy** (used by S9 downloads, built in Round 4): same video stream copied, audio to AAC, text subs to
   `mov_text` and sidecar `.srt`, MP4 container. Same quality. Stored in `media-cache/<contentKey>/phone.mp4`; size is
   about the original. Only made on request.

## Files to touch

| File | Change |
|---|---|
| `ui/lib/video/ffmpeg.js` | new. Find binaries, version, hardware encoder detection (`ffmpeg -hide_banner -encoders`, then a 1-frame test encode per candidate). |
| `ui/lib/video/probe.js` | new. `ffprobe -show_streams -show_format -of json`, normalised result, cache. |
| `ui/lib/video/plan.js` | new. Pure function `planPlayback(probe, caps, prefs)` -> plan. |
| `ui/lib/video/stream.js` | new. Spawns ffmpeg for remux/transcode from an offset, pipes fMP4 to the HTTP response, kills on disconnect, one live stream per item. |
| `ui/lib/video/subs.js` | new. Extract/convert to WebVTT. |
| `ui/lib/video/jobs.js` | new. Background queue with pause-while-gaming. |
| `ui/server.js` | `/api/media/:id/play`, `/api/media/:id/stream?start=`, `/api/media/:id/subs/:n.vtt`, `/api/video/caps` (POST from renderer), `/api/video/jobs`. |
| `test/fixtures/` | none committed. Tests generate tiny clips with ffmpeg at run time and skip with a clear message when ffmpeg is missing. |
| `test/video-plan.test.js`, `test/video-probe.test.js`, `test/video-jobs.test.js`, `test/video-stream.test.js` | new. |

## Data shapes

```ts
type ProbeResult = {
  schemaVersion: 1; contentKey: string; container: string; durationSec: number;
  video: { index: number; codec: string; profile?: string; pixFmt?: string; width: number; height: number; hdr: boolean }[];
  audio: { index: number; codec: string; channels: number; language?: string; title?: string; default: boolean }[];
  subs:  { index: number; codec: string; language?: string; title?: string; forced: boolean; text: boolean }[];
  sidecarSubs: { file: string; language?: string }[];
};
type PlaybackCaps = { video: { [codec: string]: boolean }; audio: { [codec: string]: boolean }; containers: { mp4: true; webm: boolean; mkv: boolean } };
type PlayPlan = {
  schemaVersion: 1; mode: 'direct' | 'remux' | 'transcode';
  url: string; audioIndex: number; subtitleTracks: { n: number; label: string; url: string }[];
  encoder?: 'h264_nvenc' | 'h264_qsv' | 'h264_vaapi' | 'h264_amf' | 'libx264';
  reason: string;                                   // shown in a "why" line in the player info panel
};
type VideoJob = { id: string; kind: 'probe' | 'subs' | 'phone-copy'; contentKey: string; state: 'queued' | 'running' | 'paused' | 'done' | 'failed'; progress: number; message?: string };
```

## Implementation steps

1. [sonnet] `ffmpeg.js` detection + `probe.js` + tests (skip when ffmpeg missing).
2. [sonnet] `plan.js`: table-driven tests covering MP4 H.264/AAC (direct), MKV H.264/AC-3 (remux), MKV HEVC with and
   without caps (direct/transcode), MPEG-2 (transcode), PGS selected (transcode + burn-in), downgrade after error.
3. [opus] `stream.js`: offset seeking, keyframe alignment, killing ffmpeg on client disconnect, no orphan processes on
   Windows (use `taskkill /T` like `runner.js` `forceKill`).
4. [sonnet] `subs.js` and `jobs.js` with pause-while-gaming (inject `isBusy`).
5. [sonnet] Server routes and renderer caps report. Commit `S4: probe, play plans, remux/transcode fallback, subtitles`.

## Acceptance checks

- `test/video-plan.test.js` passes (pure, no ffmpeg needed).
- With ffmpeg present: `test/video-probe.test.js` reads a generated 2 s MKV with AC-3 audio and an SRT track;
  `test/video-stream.test.js` gets a playable fMP4 from `remux` (ffprobe of the output shows AAC) and from an offset;
  closing the HTTP request ends the ffmpeg process within 2 s.
- `test/video-jobs.test.js`: a job pauses while `isBusy()` is true and resumes; no two jobs run at once.
- By hand: a DTS MKV plays with sound in the Electron window; seeking works in remux mode; starting a game pauses a
  running subtitle job; the movie's resolution is unchanged (check with ffprobe on a phone-ready copy).

## Risks

- ffmpeg licensing and which build to fetch (R-FFMPEG). Never commit binaries.
- Live transcode of 4K on CPU may not reach real time; say so up front.
- HDR tone-mapping (R-HDR). Dolby Vision profile 5 files may show wrong colours even with tone-mapping.
- Chromium native HLS support is not assumed; S4 uses progressive fMP4, not HLS.

## Not in S4

1080p conversion (paused), compression (dropped), streaming to other devices (S8 reuses `stream.js`).

## As built (2026-12-10)

Files: `ui/lib/video/{cache,ffmpeg,probe,plan,stream,subs,jobs,routes}.js`; tests `test/video-*.test.js` (real-ffmpeg parts
skip with a message when ffmpeg is missing); routes wired in `ui/server.js`; renderer reports caps with `canPlayType`
(`reportVideoCaps` in `index.html`). `npm test`: 450 pass. Deviations and corrections:

- Caps use `canPlayType`, not `MediaSource.isTypeSupported`; AC-3/E-AC-3/DTS/TrueHD are always "not playable" (Electron never plays them).
- Cache folders replace `:` in content keys (Windows). `plan.json` holds the remembered downgrade.
- Remux seeks land 0.135 s past the asked start (ffmpeg B-frame lead-in); `stream-start` returns the real start and the player adds it. Subtitles are shifted with `?shift=`.
- `/play` returns `url` for direct, or `/api/media/<id>/stream?start=` plus `streamTail` and `startUrl` for remux/transcode.
- `POST /api/media/:id/playback-error` steps the mode down and remembers it.
- Jobs freeze the ffmpeg process tree with `procs.freeze` while `isGameRunning()`.
- Tone-mapping: libplacebo, else zscale+tonemap, else a "may look washed out" warning (see research.md R-HDR).
- Media items arrive with S3; until then no id resolves.
- Browser drive (2026-12-10): caps report, remux of an H.264 + AC-3 MKV (played in Chromium, offset seek, `ffprobe` shows H.264 320x240 + AAC) and no orphan ffmpeg were checked; see the S3 spec.
