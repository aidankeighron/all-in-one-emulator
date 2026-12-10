# Research notes (console-platform)

Researched 2026-12-10. Facts marked "(memory)" come from prior knowledge and were not re-checked against a live source in this pass.

---

## R-FFMPEG: which ffmpeg to offer as a one-click Windows download; Linux detection

**Question.** Which Windows ffmpeg build should the app download, GPL or LGPL, which builds have the hardware encoders, what URL pattern fits `emulators.json` `windows.release`, and how should Linux detect ffmpeg/ffprobe?

**Findings.**
- **BtbN/FFmpeg-Builds (GitHub).** Has a floating `latest` release tag "always pointing to the latest build". There are 12 win64 assets, in this pattern:
  - `ffmpeg-master-latest-win64-{gpl|lgpl}[-shared].zip`
  - `ffmpeg-n9.1-latest-win64-{gpl|lgpl}[-shared]-9.1.zip` (the same again for n8.1)
  - The `lgpl` variant drops GPL-only libraries, notably libx264 and libx265. `nonfree` (fdk-aac) is not published for download.
  - It keeps the last 14 dailies, plus the last build of each month for 2 years.
  - `scripts.d` includes ffnvcodec (NVENC/NVDEC), amf, onevpl (QSV), vaapi, vulkan, libplacebo, opencl, zimg, x264, x265 and svtav1. The LGPL build should keep all of the hardware ones, because only x264 and x265 are GPL-only.
- **gyan.dev.** Only GPLv3 builds (essentials, full, full-shared; release 9.1 from 2026-11-20, plus git). There is no LGPL build.
  - Stable URLs: `https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip` (or `.7z`), each with `.ver` and `.sha256` files beside it.
  - All builds have amf, cuda, nvenc, d3d11va and libvpl (QSV). Essentials has zimg. libplacebo, vulkan and opencl are in the **full** build only, which ships as `.7z` only and so needs a 7z extractor.
  - GitHub mirror: GyanD/codexffmpeg.
- **License when the app downloads but does not bundle.**
  - When the user fetches an unmodified upstream binary from its upstream URL, the app is not distributing it, so the app takes on no GPL/LGPL obligations. Upstream's own release already carries the license and source offer. The app links nothing, because it calls ffmpeg as a separate process (CLI). (Not legal advice.)
  - GPL obligations would start if we re-host or bundle the binary in our installer. In that case, prefer the LGPL build or ship license text and a source offer.
  - The repo's `package.json` says `"license": "UNLICENSED"`, which only matters if we bundle.
- **Linux detection.**
  1. Use a user-configured path first.
  2. Then look on `PATH` (`which ffmpeg ffprobe`).
  3. Then check these folders: `/usr/bin`, `/usr/local/bin`, `/snap/bin`, `~/.local/bin`, `/home/linuxbrew/.linuxbrew/bin`, `/usr/lib/jellyfin-ffmpeg/` (memory, unconfirmed), and the app's own download folder.
  4. Check capabilities with `ffmpeg -hide_banner -encoders` (look for `h264_nvenc`, `h264_qsv`, `h264_amf`, `h264_vaapi`, `libx264`) and `ffmpeg -filters` (look for `zscale`, `libplacebo`, `tonemap_opencl`).
  - Distro packages: Debian/Ubuntu `ffmpeg` (includes ffprobe), Arch `ffmpeg`. Fedora ships `ffmpeg-free` by default, **without libx264/libx265**. The full build is RPM Fusion's `ffmpeg` (`dnf swap ffmpeg-free ffmpeg --allowerasing`).

**Recommendation.** Offer **BtbN `n<ver>-latest-win64-gpl`** as the default download: static, with every hardware encoder plus libx264, zimg and libplacebo. Keep `lgpl` as an option or fallback. Proposed entry, in the same shape as the existing `release` entries:
```json
"release": [
  { "api": "https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/tags/latest", "asset": "ffmpeg-n[0-9.]+-latest-win64-gpl-[0-9.]+\\.zip$" },
  { "url": "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip" }
]
```
- Use `releases/tags/latest`, not `releases/latest`, because BtbN publishes daily releases too.
- The `url` fallback is the stable master-build name, which never changes. The `url` key does not exist yet in the loader, so add it or reuse `query`.
- Pick the highest `n<ver>` asset when several match.
- gyan.dev essentials is the second source, verified with its `.sha256` file.
- On Linux, detect only. Do not download; tell Fedora users to install the RPM Fusion build.

**Sources.**
- https://github.com/BtbN/FFmpeg-Builds
- https://github.com/BtbN/FFmpeg-Builds/releases/tag/latest
- https://github.com/BtbN/FFmpeg-Builds/tree/master/scripts.d
- https://www.gyan.dev/ffmpeg/builds/
- https://fedoraproject.org/wiki/Eligible_Multimedia_Packages
- https://linuxcapable.com/install-ffmpeg-on-fedora-linux

**Not verified.**
- The GitHub API returned **HTTP 403** from this sandbox (the repo is not attached to the session). So the `releases/tags/latest` JSON shape, and whether BtbN's `releases/latest` really points elsewhere, were not checked. The asset names come from the HTML release page.
- Whether the BtbN LGPL build really includes NVENC, AMF, VPL and libplacebo was inferred from the build scripts and not run.
- The jellyfin-ffmpeg install path.
- No legal review of the license reasoning.

---

## R-HDR: tone-mapping HDR to SDR in a live transcode

**Question.** Which ffmpeg filter chain should tone-map HDR10, HLG and Dolby Vision to SDR during a live transcode, what builds and hardware does each chain need, and how do we detect HDR from ffprobe?

**Findings.**
- **libplacebo** (`-vf libplacebo=...`).
  - Needs a build with libplacebo and Vulkan, plus a Vulkan-capable GPU. BtbN builds and gyan **full** have these.
  - Highest quality. It handles HDR10, HLG, HDR10+ (`st2094-40`) and **Dolby Vision RPU** (`apply_dolbyvision`, on by default; DV output is forced to BT.2020+PQ before mapping to the target).
  - `tonemapping=auto` is the default. Options include `peak_detect` and `contrast_recovery`.
  - Reported speed: about 1.4x to 3.4x realtime for 4K/1080p HDR10 on a GPU (mailing-list anecdote).
- **zscale + tonemap** (CPU).
  - Needs zimg, which is in BtbN and gyan essentials. Works on any hardware but is slow at 4K (forum reports call it "painfully slow").
  - No DV reshaping, so P5 comes out with green/purple colors.
  - Typical chain (memory): `zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p`
- **tonemap_opencl.** Handles PQ/HLG input (doc: "HDR(PQ/HLG) to SDR"). Needs OpenCL (gyan full or BtbN). Fast on GPU. No DV.
- **tonemap_vaapi.** "Only accepts HDR10 as input" (no HLG, no DV). Intel/AMD on Linux.
- **tonemap_cuda.** **Not in upstream ffmpeg docs**: there is no tonemap_cuda among the CUDA filters. It exists only in forks such as jellyfin-ffmpeg (memory).
- **Dolby Vision profile 5.** Uses IPTPQc2 with no HDR10-compatible base layer, so any chain that ignores the RPU produces green/purple colors. Only libplacebo (and forks like jellyfin-ffmpeg) apply the RPU reshaping. L2 trims are reportedly not applied by open-source tools. Profiles 8.1 and 7 have an HDR10 base layer and degrade gracefully.
- **Detection with ffprobe**: `ffprobe -v error -select_streams v:0 -show_streams -show_frames -read_intervals %+#1 -of json`
  - `color_transfer=smpte2084` means PQ (HDR10/HDR10+/DV), and `arib-std-b67` means HLG. HDR sources also report `color_primaries=bt2020`.
  - Side data (memory): `DOVI configuration record` (fields `dv_profile` and `dv_bl_signal_compatibility_id`; P5 has compat id 0), `Mastering display metadata`, `Content light level metadata`, and `HDR Dynamic Metadata SMPTE2094-40 (HDR10+)`.
  - P5 streams may report unknown/unspecified transfer, so treat **any DOVI record with profile 5** as needing libplacebo.

**Recommendation.** Use a probe-driven ladder:
1. **If** libplacebo is in `ffmpeg -filters` **and** Vulkan works, use: `-init_hw_device vulkan -vf "libplacebo=tonemapping=auto:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=yuv420p"`, then the hardware or x264 encoder. This is the only path for DV P5.
2. Otherwise, use `tonemap_opencl` if OpenCL works (HDR10/HLG).
3. Otherwise, use the CPU zscale+tonemap chain at reduced resolution (scale to 1080p first).
4. If the source is DV P5 and libplacebo is not available, refuse to transcode, or warn "colors will be wrong".
5. Skip tone-mapping entirely when the client can display HDR (direct play).
- Cache the result of a 1-frame test run of each filter at startup.

**Sources.**
- https://ffmpeg.org/ffmpeg-filters.html (sections libplacebo, tonemap_opencl, tonemap_vaapi, CUDA filters)
- https://forum.doom9.org/archive/index.php/t-186132.html
- https://lists.cinelerra-gg.org/pipermail/cin/2025-April/009721.html
- https://emby.media/compared/tone-mapping.html
- https://forum.jellyfin.org/t-dolby-vision-p5-is-pink-green-and-tone-mapping-won-t-work
- https://emby.media/community/topic/144597-using-libplacebo-to-fix-the-dolby-vision-profile-5-transcoding-tonemapping-issue/

**Not verified.**
- The exact zscale chain and the ffprobe side-data names and fields (from memory, not checked against the docs).
- Real speed numbers: the Emby benchmark figures did not render, and nothing was run locally.
- Whether libplacebo runs headless on Windows Intel/AMD iGPUs.
- Whether the P5 `color_transfer` value is actually reported as unknown.

---

## R-TMDB: terms, attribution, limits, auth

**Question.** What do TMDB's current API terms require (attribution text, logo rules), what are the rate limits, how are the v3 key and the v4 token sent, how are image URLs built, and may an open-source app let each user enter their own free key?

**Findings.**
- **Terms** (last updated 2023-10-20).
  - The free license is non-commercial. Commercial use (fees, ads, primary purpose is revenue) needs a written agreement (sales@themoviedb.org).
  - Cached data is limited to **6 months**.
  - Using TMDB content to train or operate ML/AI is prohibited.
  - The license is non-transferable and non-sublicensable.
  - On termination you must delete cached TMDB content.
- **Attribution.**
  - Use an approved TMDB logo, less prominent than your own.
  - Show this exact notice, in About/Credits: **"This product uses the TMDB API but is not endorsed or certified by TMDB."**
  - Call it "TMDB" or "The Movie Database" and link to https://www.themoviedb.org.
  - Do not change the logo's color, aspect ratio or orientation. Allowed colors are white, black or approved brand colors (#0d253f, #01b4e4, #90cea1).
  - Logos come as SVG in 5 variants.
- **Rate limits.** About **40 requests/second** (the old 40 per 10 s limit was removed in Dec 2019). Respect HTTP **429**. No concurrency figure is published.
- **Auth.**
  - v3 API key: send it as the query parameter `?api_key=KEY`.
  - Read access token: send it as the header `Authorization: Bearer TOKEN`.
  - Both give the same access, and the Bearer token works on both v3 and v4 endpoints.
- **Images.**
  - `GET https://api.themoviedb.org/3/configuration` returns `images.secure_base_url` (`https://image.tmdb.org/t/p/`) and the size lists.
  - URL format is `base + size + file_path`, e.g. `https://image.tmdb.org/t/p/w500/<poster_path>`.
  - Sizes include `w500` and `original`; read the rest from the config.
- **User-supplied keys in open source.** The terms and FAQ say nothing explicit about this. Non-transferability argues against shipping one shared key in the source code. If each user applies for their own free key and enters it, every user is the licensee and the use stays non-commercial.

**Recommendation.**
- Have each user paste their **own read access token**, sent as a Bearer header, and also accept a v3 key and send it as `api_key`.
- Never commit a shared key.
- Show the exact notice and an unmodified TMDB SVG logo in About/Credits, linking to themoviedb.org.
- Keep the request rate under about 20/s with backoff on 429.
- Refresh cached metadata within 6 months and fetch `/configuration` on a schedule (e.g. every few days).
- Keep the app free, with no ads.
- Do not feed TMDB data into any AI feature.

**Sources.**
- https://www.themoviedb.org/api-terms-of-use
- https://developer.themoviedb.org/docs/faq
- https://www.themoviedb.org/about/logos-attribution
- https://developer.themoviedb.org/docs/rate-limiting
- https://developer.themoviedb.org/docs/authentication-application
- https://developer.themoviedb.org/docs/image-basics

**Not verified.**
- No TMDB statement on per-user keys in open-source apps; ask TMDB support if certainty is needed.
- Whether the AI clause would affect any planned "smart" features.
- The full size list in `/configuration` (not called; it needs a key).
