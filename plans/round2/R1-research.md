# R1 Research: R-FFMPEG, R-HDR, R-TMDB

Builder: **[opus]**. The owner runs this step separately; a Sonnet session executing Round 2 only checks that
`plans/console-platform/research.md` exists with the three sections below before starting the step that needs each
(R-FFMPEG before P2 step 1 and P4; R-HDR before P2 step 3; R-TMDB before P3 step 6). If a section is missing, use the
"fallback if not researched" line and note it in HANDOFF.

Output: `plans/console-platform/research.md` (create it; Round 3 appends its own items). Keep each item to one screen:
answer, sources (URL + date read), what the code must do, what is still unknown. If a source can't be reached from the
container (network/proxy), say so instead of guessing. Commit as `Plan: research R-FFMPEG, R-HDR, R-TMDB`.

## R-FFMPEG

Questions:
1. Windows builds: BtbN/FFmpeg-Builds (GitHub releases) and gyan.dev. For each: exact asset name pattern for win64
   GPL and LGPL (e.g. `ffmpeg-master-latest-win64-gpl.zip`, `ffmpeg-n7.1-latest-win64-gpl-7.1.zip`), whether
   `https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/latest` returns them (the `latest` tag), zip layout
   (`<top>/bin/ffmpeg.exe`, `ffprobe.exe`), size, update cadence, whether a checksum file is published.
2. Licence: does downloading a GPL build at the user's request (not shipped in the app/installer) put any obligation on
   this UNLICENSED app? Which encoders each build has: `libx264`, `libopenh264`, `h264_nvenc`, `h264_qsv`, `h264_amf`;
   filters `zscale`, `libplacebo`, `tonemap_opencl`.
3. Linux detection: `PATH`, `/usr/bin`, `/usr/local/bin`, `/snap/bin`; does an AppImage keep `PATH`; Flatpak runtimes'
   ffmpeg is not usable from the host (confirm). Distro builds with/without `libx264` (Fedora's `ffmpeg-free`).
4. Windows known folders to search: `%ProgramFiles%\ffmpeg\bin`, `C:\ffmpeg\bin`, scoop
   `%USERPROFILE%\scoop\apps\ffmpeg\current\bin`, winget `%LOCALAPPDATA%\Microsoft\WinGet\Links`, Chocolatey
   `C:\ProgramData\chocolatey\bin`. Confirm or correct.
5. Minimum ffmpeg version needed for `-movflags frag_keyframe+empty_moov+default_base_moof`, `-copyts`/`-output_ts_offset`.

Feeds: `emulators.json` `tools.ffmpeg.windows.release` entries (P4), the search list in `ui/lib/video/ffmpeg.js` (P2.1),
encoder order (P2.3).

Fallback if not researched: source = BtbN `releases/latest` with asset `win64-gpl\.zip$` (pending owner Q1), search list
as above, minimum version 4.4.

## R-HDR

Questions:
1. How to tone-map HDR10/HLG to SDR BT.709 in a live H.264 transcode with ffmpeg: `zscale`+`tonemap` (needs libzimg),
   `libplacebo` (Vulkan), `tonemap_opencl`, `tonemap_vaapi`, NVENC/QSV paths. Give the exact `-vf` chain for the software
   path and for at least one GPU path, with real-time speed notes for 4K.
2. How to detect HDR from ffprobe: `color_transfer` `smpte2084` (PQ) / `arib-std-b67` (HLG), `color_primaries` `bt2020`,
   side data `DOVI configuration record` (Dolby Vision profile 5/7/8). What to do with DV profile 5 (no HDR10 base layer).
3. Can Electron/Chromium play HDR10 HEVC/VP9/AV1 directly on Windows/Linux (so no tone-map is needed in `direct` mode)?

Feeds: `probe.js` `hdr` field (P2.1), `plan.js` reason text (P2.2), transcode args in `stream.js` (P2.3).

Fallback if not researched: `hdr = color_transfer in {smpte2084, arib-std-b67}`; transcode adds
`zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p`
only when `ffmpeg -filters` lists `zscale` and `tonemap`; otherwise the info line says "HDR: may look washed out".

## R-TMDB

Questions:
1. Current API terms for personal, non-commercial use with the user's own key; must the app show attribution and the
   logo, exact required text ("This product uses the TMDB API but is not endorsed or certified by TMDB."?), logo files
   and whether the logo may be committed to the repo (licence/branding page) or must be fetched.
2. Rate limits today (the old 40 per 10 s limit was removed in 2019; is there a documented soft limit?), 429 handling,
   `Retry-After` header.
3. v3 API key (query `api_key`) vs v4 read access token (`Authorization: Bearer`): both accepted on v3 endpoints?
   Token lengths/format (to validate input). Endpoint to test a key cheaply (`/3/authentication` or `/3/configuration`).
4. Endpoints and fields: `search/movie?query=&year=`, `search/tv?query=&first_air_date_year=`, `tv/{id}/season/{n}`,
   `configuration` (image base URL), poster sizes (`w342`), language parameter.
5. Caching rules: may posters/metadata be cached locally indefinitely?

Feeds: `ui/lib/media/tmdb.js` and the Settings -> Movies tab (P3 step 6), README section (P3 step 7).

Fallback if not researched: attribution text above, no logo (text only), 4 requests/s max with exponential back-off on
429 honouring `Retry-After`, accept both key types, test with `GET /3/configuration`, images from
`https://image.tmdb.org/t/p/w342`. Mark "R-TMDB not done: check terms before relying on it" in HANDOFF.
