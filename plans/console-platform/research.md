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

---

# Round 3 research (2026-12-11, planner session)

Checked live: crates.io API, iroh docs, Electron docs, Google ML Kit docs, the Ryubing source (sparse clone of
`https://git.ryujinx.app/projects/Ryubing.git`, master `c2c26de` = Canary-1.4.6, 2026-12-09; latest stable tag 1.4.0,
2026-11-30). Not reachable from the container: github.com / raw.githubusercontent.com (proxy 403), so LibHac source and
GitHub READMEs were not read directly. "(memory)" = not re-checked.

## R-IROH: iroh version, relays, blobs, discovery, platforms

**Findings.**
- **iroh 1.0 shipped 2026-06-15**; current `iroh` **1.7.0** (2026-12-10), MSRV 1.91 (container has rustc 1.97). Promise:
  any v1 endpoint talks to any other v1 endpoint; wire changes only in major releases. Depends on `ed25519-dalek`
  `>=3.0.0-rc.0, <4` (so an Ed25519 seed we generate can be the iroh secret key: device id = iroh endpoint id).
  Features include `tls-ring` / `tls-aws-lc-rs`, `portmapper` (default).
- **n0 public relays**: free, rate-limited (limits not published, tuned as needed), "development and hobby use only",
  no SLA, metadata (IPs, timing, volume) visible to the relay, and **only the latest stable iroh is officially
  supported** (older versions may be dropped). n0 sells shared/managed relays; `iroh-relay` (1.7.0) is self-hostable
  with a configurable `[limits]` section. Throttling applies to relayed traffic only, never to direct paths.
- **iroh-blobs is still 0.x** (0.105.0, 2026-11-13; BLAKE3/bao, own store, `irpc`, `iroh-tickets`). Not covered by
  the 1.0 promise.
- **LAN discovery** is a separate n0 crate: `iroh-mdns-address-lookup` 0.6.1 (repo n0-computer/iroh-address-lookups,
  uses `swarm-discovery`). It looks up addresses **by endpoint id**; it is not a service browser.
- Windows/Linux builds are first-class (memory: n0 CI covers them); Android via the FFI work is Round 4.

**Recommendation (what the code must do).**
- Use `iroh = "1.7"` (caret) with `Cargo.lock` committed; update netd at least each release (public relays only
  support the latest).
- **Custom transfer protocol over plain iroh streams**, not iroh-blobs (pre-1.0, BLAKE3 ids where the catalog uses
  sha256, its own store duplicating the library). Add per-chunk sha256 so a bad source is caught per chunk.
- Build the endpoint without n0 DNS/pkarr publishing (check the 1.7 builder: `Endpoint::empty_builder` or equivalent on
  docs.rs) and add `iroh-mdns-address-lookup` for the LAN. Away-from-home addresses come from the signed gossip (S6).
- Relay setting: empty = n0 defaults, `off` = LAN only, or the owner's own `iroh-relay` URLs (README Q3).
- Tests force a relay path with a local relay (iroh `test-utils` feature or `iroh-relay --dev`), never n0's relays.

**Not verified.** Exact 1.7 API names (builder, address lookup, connection path type); Windows binary size; battery use.

**Sources.** https://iroh.computer/blog/v1 · https://docs.rs/crate/iroh/1.0.0 · https://iroh.computer/blog/iroh-1-0-1 ·
https://docs.iroh.computer/iroh-services/relays/public · https://docs.iroh.computer/relays/rate-limiting ·
crates.io API for iroh, iroh-relay, iroh-blobs, iroh-mdns-address-lookup (2026-12-11).

## R-PAKE: CPace vs SPAKE2

**Findings.**
- `spake2` 0.4.0 (RustCrypto/PAKEs, 2026-01-25, ~2.4 M downloads; SPAKE2 is RFC 9382). The repo states: "Crates in
  this repository have not yet received any formal cryptographic and security reviews."
- CPace crates are young/small: `cpace` 0.1.0 (2020, abandoned), `pake-cpace` 0.1.8 (jedisct1), `pakery-cpace` 0.6.2.
  CPace is still a CFRG draft (memory). No audit statement found for any of them.

**Recommendation.** **`spake2` 0.4 (Ed25519 group, asymmetric A/B roles)** with both device ids as identities, then
explicit key confirmation (HMAC over the transcript, each direction) before anything is trusted; 3 tries per code,
lockout as S5 says, LAN only. Record "unaudited crate" in the S5 security review.

**Sources.** https://github.com/RustCrypto/PAKEs (README via fetch) · crates.io API (spake2, cpace, pake-cpace, pakery-cpace).

## R-QRLIB: QR rendering on the desktop, scanning on Android

**Findings.**
- Rust `qrcode` 0.15.0 (2026-11-19, ~30 M downloads, MIT/Apache-2.0, memory for licence) renders SVG strings.
  `fast_qr` 0.14 is an alternative.
- Android: **Google code scanner** (`play-services-code-scanner`, `GmsBarcodeScanning.getClient().startScan()`) scans
  without the app holding the camera permission; runs in Play services; API 21+. Custom camera UI = ML Kit barcode API.

**Recommendation.** netd renders the QR as SVG (`qrcode` crate) and returns it with `pair.start`; the page shows it as
an `<img src="data:image/svg+xml;base64,...">`. No vendored JS QR library. Android (Round 4) uses the Google code
scanner (needs Play services; ZXing/zxing-cpp as fallback for de-Googled phones).

**Sources.** crates.io API (qrcode, fast_qr) · https://developers.google.com/ml-kit/code-scanner

## R-SAFESTORAGE: Electron safeStorage on Linux

**Findings.**
- `getSelectedStorageBackend()` (Linux) returns `basic_text`, `gnome_libsecret`, `kwallet`, `kwallet5`, `kwallet6`, or
  `unknown` before `ready`. `basic_text` = hard-coded password, i.e. effectively unprotected; chosen when the desktop is
  not recognised or with `--password-store="basic"`.
- **Sync methods are deprecated** (`isEncryptionAvailable`, `encryptString`, `decryptString`) and slated for removal in
  Electron 46. Use `isAsyncEncryptionAvailable()`, `encryptStringAsync()`, `decryptStringAsync()` (returns
  `{ shouldReEncrypt, result }`). All only after `app` `ready`.
- `setUsePlainTextEncryption(bool)` exists (Linux; in-memory password when no keyring); not useful for persistence.

**Recommendation.** Electron main keeps a random 32-byte **wrap key** in `<configDir>/identity/wrap.bin`, encrypted with
`encryptStringAsync`, only when async encryption is available **and** the backend is not `basic_text`/`unknown`.
It hands the key to `emu-netd` on stdin at spawn. netd encrypts its secrets file with it. Otherwise (no keyring,
`npm run server`, headless) the secrets file is plain with mode 0600 and Fix-it says so. Re-encrypt when
`shouldReEncrypt` is true.

**Sources.** https://www.electronjs.org/docs/latest/api/safe-storage

## R-RYUFW: how Ryubing installs firmware

**Findings (Ryubing source, master c2c26de; the flag is also in stable tag 1.4.0).**
- `--install-firmware <path>` exists (`src/Ryujinx/Utilities/CommandLineState.cs`). It accepts a `.zip`, `.xci` or a
  directory, but it opens the **GUI** and runs `HandleFirmwareInstallation`, which shows a **Yes/No confirmation
  dialog** first. Not silent.
- The installer (`Ryujinx.Horizon/Sdk/Ncm/Impl/ContentManager.cs` `InstallFirmware`): resolves the BuiltInSystem
  content dir, deletes `<content>/temp`, writes each NCA as `<content>/temp/<ncaId>.nca/00` (zip entries named
  `*.nca` or `<id>.nca/00`; `.cnmt` is stripped from `*.cnmt.nca`), then **deletes `<content>/registered` and moves
  `temp` to `registered`**. `VerifyFirmwarePackage` needs `header_key` (throws `MissingKeyException("HeaderKey is
  empty...")`).
- The installed version is read from title `0100000000000809` (SystemVersion) inside the NCAs, which needs the keys to
  decrypt. At game start the log has `Using Firmware Version: <version>` (empty when none).
- Keys: Ryujinx loads `~/.switch/{prod,title,console,dev}.keys` (user-profile mode) and then `<data root>/system/*.keys`
  (data root wins). Its own key importer requires lines `^[a-z0-9_]+ = [a-z0-9]+$` (prod) and
  `^[a-z0-9]{32} = [a-z0-9]{32}$` (title).

**Recommendation.** The menu installs firmware itself, mirroring that layout: unpack NCAs into
`<data root>/bis/system/Contents/temp/<ncaId>.nca/00`, rename the old `registered` to
`registered.emulator-menu.bak` (one backup), move `temp` to `registered`. Accept `.zip` or a folder (no `.xci`: that
needs keys to parse). Keep a fallback button that runs Ryujinx with `--install-firmware <path>` (the owner answers its
dialog). Firmware version = the owner's label / file name, then confirmed from the `Using Firmware Version:` log line.

**Not verified.** That BuiltInSystem maps to `<data root>/bis/system/Contents` (memory, matches the existing S7 note);
behaviour in the Flatpak sandbox; whether the `.nca` naming check differs in older releases.

## R-RYULOG: log lines for missing keys / old firmware

**Findings (same source).**
- Log file: `<Logs dir>/<appName>_<version>_<yyyy-MM-dd_HH-mm-ss>.log` (`FileLogTarget.cs`); Logs dir is under the
  data root (`Logs`) in most modes. Line format e.g. `00:00:00.016 |N| Application ReloadConfig`.
- `Your key set is missing a key with the name: <name>` (`ApplicationLibrary.cs`, Warning) -> when `<name>` is
  `key_area_key_application_XX` / `titlekek_XX` / `master_key_XX`, the keys are older than the game (generation XX).
- `The header key is incorrect or missing and therefore the NCA header content type check has failed. Errored File: <p>`.
- `Keys not found` (Headless). GUI errors are `UserError` codes: NoKeys=0x1, NoFirmware=0x2, FirmwareParsingFailed=0x3
  ("most likely related to keys"), ApplicationNotFound=0x4 (shown as RYU-000N in dialogs).
- `Using Firmware Version: <v>`; `Installing firmware <v>`; `System version <v> successfully installed.`

**Recommendation.** `keys.js` maps these lines (case-sensitive substrings, value after `name: ` trimmed to
`[a-z0-9_]+`) to the S7 plain messages. "Firmware older than the game needs" has no clean log line: show the generic
firmware message when the log has `Using Firmware Version:` and the game fails with a firmware/NCA error; mark it
"best effort". The LibHac exception texts behind these were **not** read (GitHub blocked).

## S5 security review (2026-12-11)

Reviewer: Opus (P1 step 7). Scope: S5 as built (`crates/emu-core`, `crates/emu-netd`, `ui/lib/netd/*`,
`ui/lib/devices*.js`, `ui/assets/devicesui.js`, `electron/main.js` `createSecretWrap`) against the S5 threat table plus
token handling, stdin handshake, logs, key file modes, test-mode guard, ALPN gating, QR rendering, route validation.

### How it was checked

- Read all of the above; `cargo test --workspace` (emu-core 57, emu-netd 5 unit + 6 e2e), `cargo clippy --workspace
  --all-targets` clean, `npm test` 528/528 (525 before + 3 new in `test/s5-security.test.js`).
- **Log grep, end to end through the real servers**: three `node ui/server.js` with temp `HOME`/`XDG_CONFIG_HOME`,
  `EMU_NETD_BIN` = debug netd, one test LAN dir; QR pairing, code pairing with one wrong code, all via `/api/devices/*`.
  The QR secret `s`, both codes and both SASes (with and without the space) were collected from the HTTP responses and
  grepped in every server's stdout+stderr (netd stderr is forwarded there as `[NETD]`): **0 hits**; runs of 43+
  base64url chars that are not a 52-char device id: **0**. `npm test` output: also 0 such runs. The existing
  devices-pair test and netd e2e test assert the same for the three handshake tokens. Script kept out of the repo.
- Release guard: `cargo build --release -p emu-netd`; with `EMU_NETD_TEST_LAN_DIR` set it prints "not allowed in this
  build" and exits 2 before creating any file. `scripts/build-netd.js` builds without `--features test-lan`; Node
  passes the variable only to a binary named by `EMU_NETD_BIN`; `qrText` is only in PairView in test mode.
- Files on disk after a real run: `identity/` 0700; `device.json`, `group.json`, `profile.json` 0600 (`wrap.bin` is
  written 0600 by main.js). Host check (`Host: evil.example` -> 403) and Origin check on POST (-> 403) still apply.

### Threat table (S5) as built

| Threat | Result |
|---|---|
| QR photographed, attacker pairs first | OK. First valid hello binds the session; later connects get close 1 "busy"; owner sees attacker's name + SAS on N and must press accept on N. 5 min session, monotonic expiry. |
| Attacker screen pretends to be "Living room PC" | OK by design (owner faces the screen; SAS; `group.added` toast). Fixed L1 (spoofed names) and L6 (toast named "a device" instead of the adder). |
| Guessing a short code | OK. SPAKE2 with both ids bound, A confirms first, N answers only after checking -> one online guess per attempt, nothing to test offline; wrong `confirm-A` counted, 3 per code, 10 in 10 min -> 10 min lockout (global limiter, `pair.start` refused while locked). Aborting before `confirm-A` is not counted but also yields nothing testable. |
| Stolen member device | OK for S5 scope (remove + cutoff, remove wins; ALPN gating refuses removed ids, e2e tested). Spreading the remove is S6. |
| Replay of an old pairing | OK. Fresh `s` per session, fresh nonces in proof/SAS/decision MACs, QUIC-encrypted transport authenticated by device keys, hash-linked deduped ops. |
| Clock tricks | OK. Expiry on the monotonic clock; HLC skew limit 24 h on received ops. |
| Non-member on each ALPN | OK. `sync/1`, `blob/1`, `vault/1`: close 403 "not a member" before reading anything (member check needs both peer and self to be members); unknown ALPNs fail TLS ALPN negotiation (endpoint only lists the four); `pair/1` refused (close 1) unless this device has an open session. e2e test covers sync/vault/pair and the post-removal refusal. |

### Findings

| Sev | Finding | Fix / status |
|---|---|---|
| Medium | **M1 Loopback API is the only gate.** Any local process (another OS user on a shared machine, or malware running as the user) can send `/api/devices/*` with a forged `Host`/`Origin` (they only stop browsers) and drive both sides of a pairing: e.g. enter a code and `decide accept` on the member, adding a device it controls. Pre-existing property of the menu API (it already launches programs), but group membership will later unlock catalogs and the keys vault (S7). | **Open, owner decision before S7.** Recommended: a per-run page secret (Electron/the server put a random value into the page; `/api/devices/*` POSTs must carry it), or require `pair.decide accept` to come from a gamepad/keyboard press in the menu window. Single-user console boxes are not affected in practice. |
| Medium | **M2 Wrap key never used on Linux.** `electron/main.js` line 18 sets `password-store=basic` for every run, so `getSelectedStorageBackend()` is `basic_text` and `device.json` stays a plain 0600 file (Windows DPAPI unaffected). | **Not changed (decision below).** Fix-it must keep saying "keys stored in a 0600 file" on Linux. |
| Low | **L1 Spoofable names.** `valid_name` refused control chars only, so bidi overrides/isolates and zero-width spaces were accepted in device and group names (e.g. RLO in the name shown on the SAS screen). | **Fixed**: `emu-core::identity::valid_name` also refuses U+061C, U+200B, U+200E/F, U+202A-202E, U+2060, U+2066-2069, U+FEFF (ZWJ/ZWNJ stay for emoji and scripts). Test `names_with_bidi_or_zero_width_spoofing_are_refused`. Applies to profile, group ops and pairing records. |
| Low | **L2 mDNS adverts unchecked and unbounded.** `pair.lanSessions` took name/platform/kind/sessionId from any LAN host unvalidated (only the device id was checked) and the found map grew without limit. | **Fixed**: `testlan::Session::is_valid` (device id, 16-char base32 session id, `valid_name`, known platform/kind) used for mDNS and the test LAN dir; at most 32 sessions kept/listed. Test `lan_adverts_are_validated_and_capped`. |
| Low | **L3 Loose key file modes kept.** A `device.json`/`identity/` copied or restored with 0644/0755 was read as is (only new writes were 0600). | **Fixed**: `load_or_create` puts an existing dir/file back to 0700/0600 (not symlinks; content untouched) before reading. Test `loose_permissions_are_tightened_on_load`. |
| Low | **L4 Node log guard was hex-only.** `supervisor.js` `redact` masked 40+ hex runs but not base64url (seeds, sigs, wrapped blobs), unlike netd's own guard. | **Fixed**: masks any 40+ `[A-Za-z0-9_-]` run except a 52-char base32 device id (same rule as netd). Test in `test/s5-security.test.js`. |
| Low | **L5 Code route coerced anything to text.** `POST /api/devices/pair/code` turned `{}`/arrays into "[object Object]" before passing them on. | **Fixed**: string/number of digits and spaces only, max 32. Test added. Other routes: lengths capped, `mode`/`accept` typed, ids regex-limited; netd re-validates everything (ids, names, HLC). |
| Low | **L6 "Added" toast lost the adder.** netd sends `by` as a device id; `devicesui.js` read `by.name`, so every toast said "added by a device". | **Fixed**: name looked up in the member list ("this device" for itself). |
| Low | **L7 Pairing DoS from the LAN.** Any LAN peer can connect on `pair/1` while a session is open and hold it for the 15 s pre-binding window, then reconnect, so the real member keeps getting "busy". No per-address limit (S5 text says "rate limits per remote address"); device ids are free, so only an IP-based limit helps. No bypass, only denial. | **Fixed (Round 3 P2.4)**: per-IP limit on `pair/1` (5 failed/timed-out pre-binding attempts per 60 s, then closed "busy" without touching the session); QR-mode hello wait 5 s. Test: `crates/emu-netd/tests/mesh.rs` `pair_attempts_are_limited_per_ip`. |
| Low | **L8 Control-socket block is global.** 3 wrong tokens in 10 s blocks all new control connections for 10 s, so a local process can keep the menu from reconnecting to netd. Local DoS only. | Accepted (local, same as M1's boundary). |
| Low | **L9 `wrap.bin` missing while `device.json` is wrapped**: `createSecretWrap` makes a new key; netd correctly stays locked (never a new identity), but the new key can never open the file and Fix-it shows "wrapped" not "key lost". | **Open, described only** (main.js not edited): before creating a key, if `identity/device.json` parses with `wrapped: true`, return `{ key: null, backend, error: 'missing' }`. |
| Info | `/api/devices/pair/scan` takes QR text over HTTP, while S5 says the QR is accepted from a camera only. No desktop UI uses it; N still needs SAS + accept on its own screen. | Keep for tests; gate it to test mode (or remove) when S9's phone app scans with the Rust core directly. |
| Info | Secrets in memory: `spake2` 0.4 does not zeroize its stored password; Node strings holding the token/wrap key cannot be zeroed. `spake2` is unaudited (R-PAKE). | Accepted; netd zeroizes its own copies (`Zeroizing` for token, wrap key, `s`, `k`, codes, seed). |

Checked and fine: token = 32 random bytes per spawn, stdin only (never argv/env/status/logs), hex, constant-time
compare, 5 s auth timeout, connection closed silently on a wrong token; handshake line < 4096 bytes within 10 s,
`deny_unknown_fields`, bad -> exit 2, stdin EOF -> exit < 2 s; control socket bound to 127.0.0.1 only (e2e
`control_port_is_loopback_only`); 1 MiB line/frame caps; secrets types have redacting `Debug`; `qrSvg` (generated by
the `qrcode` crate from the pairing text, no user markup) is shown only as `<img src="data:image/svg+xml,...">`, where
SVG script never runs, and every name/message in `devicesui.js` goes through `textContent`/`innerText` (the only
`innerHTML` is a static template; asserted in `test/s5-security.test.js`); no CORS headers, so other sites cannot read
`/api/devices/pair` (code, QR) cross-origin.

### Decision on `password-store=basic` (M2)

Recommendation: **keep the switch as it is for now; do not make it kiosk-only.** Reasons:
1. Kiosk mode is the main way the TV box runs, and there the keyring is locked after auto-login; the switch exists to
   stop the "unlock your login keyring" box (commit c4f2dc6). Kiosk-only would protect only the non-kiosk desktop case.
2. Mixing modes breaks the device: a non-kiosk run with a keyring would write `wrap.bin` and wrap `device.json`; the
   next kiosk run (basic_text) gets no key and netd starts **locked** - the device cannot pair or sync until started
   non-kiosk again. Users switch between kiosk and windowed runs on the same install.
3. A plain 0600 file in a 0700 dir is the documented fallback (S5, R-SAFESTORAGE) and equals the headless node (S12).
   The keyring adds protection only against other OS users / offline disk reads, not against malware running as the user.

If the owner still wants keyring protection on Linux desktops, the minimal safe change is: in `main.js`, compute the
kiosk flag before line 18 and call `appendSwitch('password-store','basic')` only when `process.platform === 'linux' &&
kiosk`, **and** in `createSecretWrap` return `{ key: null, backend }` (no wrapping) on Linux unless a setting
"protect device keys with the desktop keyring" is on and kiosk mode is off for good; with the setting turned off again
the file must be unwrapped once on a non-kiosk run. That is a product decision plus a migration, so it is not done
here. Owner check 4 in the P1 HANDOFF ("keyring -> keys protected") cannot pass on Linux until then; Windows passes.

### S7 vault note (2026-12-14, Opus, P3 step 3)

Scope: `crates/emu-core/src/vault.rs`, `crates/emu-netd/src/vault.rs`, the vault/1 branch in `net.rs`, the `serve.set`
guard in `mesh.rs`, `test/vault.test.js`. Checked by reading the code against the threats below, the Rust tests
(round trip; truncation, reorder, flipped byte, swapped/edited header, extra bytes, last-chunk flag; sealed to X not
openable by Y or with another sender id; 64 MiB streamed chunk by chunk) and the Node test with four real netd
(generated random "keys" grepped in every netd log line, every event and every control result: 0 hits).

| Threat | Result |
|---|---|
| Non-member asks for the list or an item | OK. vault/1 closes 403 before reading (ALPN gate, e2e-tested), membership re-checked per stream; the requesting netd also refuses locally (`not_member`). |
| Removed device | OK. Refused 403 even while it still believes it is a member (tested); a send in progress stops at the next chunk when the receiver stops being a member. |
| Misrouted bytes, relay, a bug that sends to the wrong peer | OK. Each item is sealed to the receiver's `boxPub` taken from the signed group record of the authenticated QUIC peer (never from a frame); the key also binds the sender's device id, so a stream replayed from another sender fails. |
| Stolen disk / copied `vault/` | Items are XChaCha20-Poly1305 under the vault key, which sits in `device.json` (0600; wrapped only where S5's wrap key is used, i.e. not on Linux today, M2). Same protection level as the device identity. |
| Tampering at rest or in transit | OK. Header hashed into every chunk's AAD, counter nonces with a last-chunk flag, size authenticated, trailing bytes refused, final sha256 checked against the entry before anything enters the index. |
| Leaks in logs/events/HTTP | OK. Only type, label, size, sha256, ids, names. Plain text exists only per 1 MiB chunk in memory (zeroized buffers) and in `vault/tmp/` exports (0600, deleted at the next netd start if Node did not). |
| Vault items in the catalog or on blob/1 | OK. The vault has its own index; `serve.set` refuses any path inside `<configDir>/vault/` (tested). |
| A malicious member | Not defended (members are trusted by design): it can request every item and can push keys files that the new device stores. Node should not overwrite an installed `prod.keys` with an auto-received one without asking (wiring note in P3-build-notes-step3.md). |

**M1 gets more weight with S7.** The local HTTP API is still the only gate for `vault.add/export/answer/request` and for
pairing. Malware running as the owner gains nothing new (it can read `prod.keys` from Ryujinx's folder anyway). But
another OS user on a shared machine can reach 127.0.0.1, drive both sides of a pairing for a device it controls, and
the auto-send then delivers the keys to it with no further step. Recommendation (Node side, not netd: netd's only
client is the supervisor): before S7 ships on multi-user machines, require the per-run page secret from M1 on
`POST /api/devices/pair/*` and `POST /api/keys/*`, and keep "Ask me before sending keys" as the owner's own extra lock
(default off per the owner). Status: **open, owner decision** (same as M1).

---

# Round 4 research (2026-12-15, planner session)

Scope follows the owner answers of 2026-12-15 (README): **Android only**, Wii games are **played locally with Dolphin on
Android**, and **Tailscale is not "home"**: streaming is strictly a LAN direct path. Checked live: LizardByte Sunshine
docs, Sunshine `master` source (`src/confighttp.cpp`, `src/network.cpp`, `src/nvhttp.cpp`, `src/stream.cpp`,
`src/entry_handler.cpp`, `src/config.cpp` via raw.githubusercontent.com), Moonlight Android `master` source (manifest,
`ShortcutTrampoline.java`, `AppView.java`, `Game.java`, `app/build.gradle`), Dolphin `master` Android source (manifest,
`StartupHandler.kt`, `EmulationActivity.kt`, `app/build.gradle.kts`), Dolphin's update API, Android developer docs
(local network permission, foreground service types and timeouts, UIDT jobs, developer verification), iroh Kotlin docs,
UniFFI docs, crates.io API. **Not reachable:** api.github.com (session not bound to those repos), so Sunshine's exact
latest release tag and which release first has the `pairing_id` PIN API were not confirmed. "(memory)" = not re-checked.

**R-IOS-BG: dropped** (owner answer Q1, Android only). No iOS research or work in Round 4.

## R-SUNSHINE: install on Windows and Linux, API and pairing, LAN-only enforcement, Moonlight launch on Android

**Question.** How does the menu install and detect Sunshine on Windows and Linux, which config keys and API calls it
uses for app entries and Moonlight pairing, how it keeps Sunshine strictly LAN (Tailscale excluded), and how the
Android app opens Moonlight on a given host and app.

**Findings.**
- **Versions.** Sunshine uses date versions (`vYYYY.MDD.HHMMSS`). 2026 releases include v2026.413 (Vulkan encode),
  **v2026.516.143833** (critical security fixes, new Windows MSI/WiX installer, Linux XDG portal/PipeWire/KWin capture,
  "bind to a specific network interface"), and v2026.817.185037 ("critical security updates"); a later release
  mentions Virtual HID Driver 2026.914. NVD lists about 11 CVEs for the package. The exact latest tag was not
  confirmed (api.github.com blocked).
- **Windows install.** MSI (x64, ARM64) is the recommended installer and runs Sunshine **as a service** by default
  (install logs in `%TEMP%\Sunshine\logs\install\`). A "lite" zip exists (unsupported; firewall and service scripts in
  `scripts\` must be run as admin). winget id **`LizardByte.Sunshine`** (community repo; can lag the GitHub release).
  Config and `apps.json` live in `%ProgramFiles%\Sunshine\config`. ViGEmBus is listed as end of life; the new Virtual
  HID Driver is a paid add-on (Sunshine docs).
- **Linux install.** Distro packages (deb/rpm from LizardByte's Cloudsmith repo or GitHub releases, Fedora Copr, Arch
  pacman repo) are recommended. **Flatpak `dev.lizardbyte.app.Sunshine`** and **AppImage** (`--install`, glibc 2.35+)
  **do not support KMS capture** (Flatpak uses NVFBC on X11 or the XDG portal on Wayland; HDR capture needs KMS).
  Flatpak needs `additional-install.sh` re-run after each install/update to sync privileged udev rules. User service:
  `systemctl --user --now enable app-dev.lizardbyte.app.Sunshine` (alias `sunshine.service`). Input problems: add the
  user to the `input` group. Config in `~/.config/sunshine`. KMS capture on a distro package needs
  `setcap cap_sys_admin+p` on the binary (memory; not on the docs page read). Flatpak app commands must be wrapped in
  `flatpak-spawn --host` to start host programs (memory).
- **Credentials.** The web UI (`https://localhost:47990`, self-signed cert) asks for a username/password on first run.
  The CLI has `sunshine --creds <user> <pass>` (source: `entry_handler.cpp` `creds()` -> `save_user_creds`), which
  overwrites the stored credentials.
- **Config keys (docs + `config.cpp`).** `origin_web_ui_allowed` = `pc` | `lan` (default) | `wan`; `upnp` (default
  off); `address_family` = `ipv4` (default) | `both`; `port` (base 47989; others derive from it); **`bind_address`**
  (empty = all interfaces; e.g. `192.168.1.100`; `127.0.0.1` = loopback only); `lan_encryption_mode` 0/1/2 (default 0),
  `wan_encryption_mode` (default 1); `external_ip`; `file_apps` (`apps.json`); `credentials_file`
  (`sunshine_state.json`). Streaming ports (memory): TCP 47984/47989/47990/48010, UDP 47998-48000.
- **Sunshine's "lan" includes Tailscale.** `src/network.cpp` `lan_ips_v4` = 192.168/16, 172.16/12, 10/8,
  **100.64.0.0/10** (RFC 6598, i.e. Tailscale/CGNAT), 169.254/16; v6 fc00::/7, fe80::/64. So
  `origin_web_ui_allowed = lan` and `lan_encryption_mode` treat a tailnet peer as LAN. This differs from S8's rule.
- **No address gate on streaming.** `nvhttp.cpp` (pairing/serverinfo/launch, ports 47984/47989) only binds to
  `get_bind_address()`; `stream.cpp`/`rtsp.cpp` use the address only to choose the encryption mode. There is **no
  setting that refuses a WAN or tailnet client for streaming**. LAN-only has to come from binding, firewall and no
  port forwarding.
- **API (`confighttp.cpp` master, docs "latest").** Basic auth with the web UI credentials on every call except
  `GET /api/configLocale`. CSRF: browsers need `X-CSRF-Token` for cross-origin POST/DELETE; **non-browser requests
  without Origin/Referer are exempt**. Routes: `GET/POST /api/apps` (POST with `index: -1` creates, current index
  updates), `DELETE /api/apps/{i}`, `POST /api/apps/close`, `GET /api/clients/list`, `POST /api/clients/unpair`,
  `unpair-all`, `update`, `GET/POST /api/config` (POST saves non-default values), `POST /api/restart`, `GET /api/logs`,
  `POST /api/password`, `GET /api/virtual-input/status`, `GET/POST /api/permissions*`, and **PIN pairing**:
  `GET /api/pin` lists pending pairing requests, `POST /api/pin {pairing_id (32 hex), pin, name}` completes one
  (blocks up to `ping_timeout`; `{"status":false}` on wrong PIN/timeout), `DELETE /api/pin {pairing_id}` cancels.
  Older releases and mirrored docs show `POST /api/pin {pin, name}` without `pairing_id`; which release switched is
  **unverified**.
- **Moonlight Android** (master, versionName 12.2, minSdk 21, targetSdk 36, package **`com.limelight`**; root build
  `com.limelight.root`). Exported **`com.limelight.ShortcutTrampoline`** (noHistory) takes string extras **`UUID`**
  (host uniqueid) or **`Name`** (host name as stored in Moonlight), and **`AppId`** or **`AppName`**, optional boolean
  `HDR`. It looks the host up in Moonlight's own database, so the **host must already be paired in Moonlight**;
  without an app extra it opens the host's app list. There is no intent to pair or add a host. `PcView` is the launcher.

**Recommendation (what the code must do).**
- **Install (S11 slice 4).** Windows: if `winget` exists, offer `winget install -e --id LizardByte.Sunshine`;
  otherwise open the official GitHub release page for the MSI (never bundle or mirror it). Linux: detect the distro and
  show the matching official command (deb/rpm/pacman repo), Flatpak as the fallback with a "no KMS capture, run
  additional-install.sh" note; never run sudo for the owner. Fix-it check: Sunshine version older than the newest
  security release the menu knows of -> "update Sunshine" (the menu stores a minimum version, bumped by hand).
- **Detect.** Windows: `%ProgramFiles%\Sunshine\sunshine.exe` and the service (service name from memory:
  `SunshineService`, confirm on a real install). Linux: `sunshine` on PATH, `flatpak info dev.lizardbyte.app.Sunshine`,
  the systemd user unit. Then `GET https://127.0.0.1:47990/api/config` (TLS accepted for loopback only).
- **Credentials.** Ask the owner once for the Sunshine web UI username/password and store them with the S5 wrap key
  (same as other netd secrets). **Do not** use `sunshine --creds` (it silently replaces the owner's password).
- **LAN-only, enforced by the menu (S8 [opus] item), in this order:**
  1. `upnp = disabled` (check and patch).
  2. **`origin_web_ui_allowed = pc`** (not `lan`, because Sunshine's `lan` includes 100.64.0.0/10). The menu and the
     phone app never need the web UI from another device: the phone sends PINs through the menu.
  3. **`bind_address` = the host's current LAN IPv4** (`address_family = ipv4`). This keeps nvhttp/stream off the
     Tailscale interface address. Re-check at every menu start; if the LAN address changed, patch and
     `POST /api/restart`. Tell the owner to use a DHCP reservation. Caveat: a Tailscale **subnet router or exit node**
     that advertises the home subnet can still route to the LAN IP; Fix-it warns when `tailscale status --json` shows
     advertised routes (detection **unverified**).
  4. Firewall: Windows rule for Sunshine's ports with `remoteip` limited to `10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,
     169.254.0.0/16,fe80::/10,fc00::/7` (needs an elevation prompt; check only if the owner says no). Do not use
     `LocalSubnet`: whether it covers the Tailscale adapter's subnet is **unverified**. Linux: check only and show a
     ufw/nft example; no automatic firewall changes.
  5. `lan_encryption_mode = 1` (encrypt when the client supports it).
  Apply config through `POST /api/config` while Sunshine runs; when it is stopped, patch `sunshine.conf` directly with
  a `.emulator-menu.bak` backup (`test/sunshine-config.test.js` on fixtures). Never suggest port forwarding.
- **App entries.** Use `POST /api/apps` (index -1 to add; find ours by name to update). Entry "Emulator Menu" runs the
  menu in console mode; per-game entries later call the menu's launch API. On Flatpak Sunshine wrap commands in
  `flatpak-spawn --host`. apps.json field names (`name`, `cmd`, `detached`, `prep-cmd`, `auto-detach`, `wait-all`,
  `image-path`) are from memory: read `GET /api/apps` output on a real install before writing.
- **Pairing Moonlight.** The phone (or TV) shows Moonlight's 4-digit PIN; the owner types it in our phone app or on
  the menu's on-screen keypad; the menu calls `GET /api/pin`, picks the single pending request (or asks which), and
  posts `{pairing_id, pin, name}`. If `GET /api/pin` is missing (older Sunshine), fall back to `{pin, name}`; if both
  fail, open `https://localhost:47990/pin`. Only from member devices on the LAN (S8 rule).
- **Launch Moonlight from the phone app.** Explicit intent to `com.limelight/com.limelight.ShortcutTrampoline` with
  `UUID` = Sunshine's uniqueid (read from `sunshine_state.json` on the host and sent in the device record; **field
  location unverified**) or `Name` = the host name, plus `AppName` = our Sunshine app name. Declare
  `<queries><package android:name="com.limelight"/></queries>`. If Moonlight is missing, open its Play Store page; if
  the host is not paired in Moonlight, show "Pair Moonlight first" and the PIN flow above. Before launching, the phone
  checks the S8 LAN rule itself (Wi-Fi, private address, direct path) so a refusal is explained before Moonlight opens.

**Not verified.** Latest Sunshine release tag and the release that introduced `pairing_id`; silent MSI flags; Windows
service name; whether `bind_address` fully avoids the Tailscale adapter on Windows; `sunshine_state.json` uniqueid
field; apps.json field names in current releases; the setcap and flatpak-spawn notes (memory).

**Sources.** https://docs.lizardbyte.dev/projects/sunshine/latest/md_docs_2configuration.html ·
https://docs.lizardbyte.dev/projects/sunshine/latest/md_docs_2api.html ·
https://docs.lizardbyte.dev/projects/sunshine/latest/md_docs_2getting__started.html ·
Sunshine master source `src/{confighttp,network,nvhttp,stream,rtsp,config,entry_handler}.cpp` (raw.githubusercontent.com,
2026-12-15) · https://github.com/LizardByte/Sunshine/releases (via search) ·
https://www.gamingonlinux.com/2026/05/sunshine-game-streaming-tool-adds-vulkan-encoding-plus-xdg-pipewire-and-kwin-direct-screencast-capture/ ·
https://winstall.app/apps/LizardByte.Sunshine · Moonlight Android master `app/src/main/AndroidManifest.xml`,
`ShortcutTrampoline.java`, `AppView.java`, `Game.java`, `app/build.gradle`.

## R-MOBILE: Android app framework, shared Rust core, background transfers, local network, QR, touch controller

**Question.** Which framework for an Android-only app that must reuse the Rust protocol code (emu-core plus the iroh
networking now in emu-netd); how to run long downloads in the background within current Android limits; what Android
17's local network permission means for mDNS, iroh direct paths and the LAN-only rule; QR scanning; and the input path
from a phone touch pad to the desktop's controller daemon.

**Findings.**
- **Shared code today.** `crates/emu-core` is explicitly "no networking, no tokio" (identity, group, pairing, catalog,
  transfer, vault, wire). iroh (`1.7`, `tls-ring`), `mdns-sd 0.22`, `iroh-mdns-address-lookup 0.6`, `if-addrs` and the
  mesh/blob/vault protocol handlers live in the **`emu-netd` binary crate** (`main.rs`, no `lib.rs`). A phone build
  cannot reuse them without a library split.
- **Bindings.** `uniffi` **0.33.0** (2026-11-25). Kotlin bindings use JNA (`net.java.dev.jna:jna` >= 5.12 as `@aar`)
  and kotlinx-coroutines >= 1.6 for async (Rust `async fn` -> Kotlin `suspend`). Rust threads calling back into Kotlin
  should attach once (`jni` crate) to avoid per-call attach cost. `cargo-ndk` 4.1.2 builds `jniLibs` per ABI.
  `jni` 0.22.5 is the hand-written JNI alternative.
- **iroh on Android.** n0 publishes Kotlin bindings (`computer.iroh:iroh` 1.0.0, from iroh-ffi via UniFFI) but the
  Maven artifact is single-platform; **Android requires a source build** (ABIs aarch64, armv7, i686, x86_64, NDK via
  `.cargo/config.toml`). n0's advice: **run iroh in a foreground service**, Android suspends background sockets; on
  backgrounding call `shutdown()`, keep the secret key, re-bind on return. Community reports (iroh-kmp, jffi):
  JNA-based UniFFI skips `JNI_OnLoad`, and **hickory-resolver (used by iroh) needs the Android context
  (`ndk-context`) or the app crashes with "android context was not initialized"**; one project reports UniFFI async
  calls never completing on Android with the n0 artifact (iroh-kmp uses Gobley, iroh 1.5.0, NDK 28.2). Our netd turns
  off n0 DNS publishing, but whether hickory is still initialised on that path is **unverified**.
- **Other frameworks** (memory): Flutter + flutter_rust_bridge, React Native + uniffi-bindgen-react-native, KMP +
  Gobley. All add a second UI runtime or plugin layer, while every hard part here (foreground services, UIDT jobs,
  SAF, explicit intents to Dolphin/Moonlight, Media3, permissions) is a plain Android/Kotlin API.
- **Background transfers.**
  - `dataSync` foreground service: Android 15+ allows **6 hours per 24 h** (shared by all dataSync services of the app),
    then `onTimeout()`; must `stopSelf()` within seconds or the app crashes; cannot start from `BOOT_COMPLETED`;
    the limit resets when the user brings the app to the foreground.
  - **User-initiated data transfer (UIDT) jobs** (Android 14+, API 34): `JobInfo.Builder.setUserInitiated(true)`,
    `RUN_USER_INITIATED_JOBS` permission, required network constraint, `setEstimatedNetworkBytes`, notification via
    `setNotification()`; may run "for an extended period as system conditions allow"; not subject to standby-bucket
    quotas; scheduled only while the app is visible; can be stopped by the system (constraint lost, thermal, memory)
    and retried, so state must be persisted; no Jetpack wrapper; below API 34 use WorkManager long-running worker
    (a dataSync foreground service). Google's own example is "download a file".
  - `connectedDevice` FGS: for talking to a local device over a network connection; needs
    `CHANGE_WIFI_MULTICAST_STATE` (or similar) declared. `mediaPlayback` for background playback.
- **Local network permission (Android 17, API 37).** Apps **targeting SDK 37** have the local network **blocked by
  default** and must declare and request **`ACCESS_LOCAL_NETWORK`** (runtime, `NEARBY_DEVICES` group; already granted
  if another group permission is). It applies to **all** sockets: outgoing/incoming TCP, UDP unicast/multicast/
  broadcast, mDNS, `.local` resolution. Denied: TCP times out, UDP gets `EPERM`. Exception: addresses picked through
  `NsdManager` with `FLAG_SHOW_PICKER` (one device, chosen in a system dialog). Apps targeting < 37 keep implicit
  access through `INTERNET` and must not request it. (Dolphin master already declares `ACCESS_LOCAL_NETWORK`.)
- **Distribution.** Google developer verification starts on certified devices from 2026-09-30 in some regions,
  globally in 2027. **ADB installs are exempt**; a free **limited-distribution account (up to 20 devices, no ID)** and
  an "advanced flow" for unverified apps exist. Play policy also expects 16 KB page-size support for apps targeting
  Android 15+ (memory; NDK r28+ aligns by default).
- **QR scanning** (R-QRLIB, unchanged): Google code scanner (`play-services-code-scanner`) scans without the camera
  permission; ML Kit for a custom view; ZXing/zxing-cpp for phones without Play services.

**Recommendation (what the code must do).**
- **Framework: native Kotlin + Jetpack Compose, Rust core through UniFFI 0.33 (proc-macro / library mode, not UDL).**
  No Flutter/React Native/KMP: Android only, and all platform-deep parts are Kotlin APIs.
- **Rust layout (S9 [opus], first step).** Split `emu-netd` into a library (new crate `crates/emu-net`, or
  `emu-netd/src/lib.rs` + thin `main.rs`) holding the iroh endpoint, mesh, blob/stream/input/control handlers and the
  LAN rule; `emu-netd` (desktop sidecar, control socket) and `crates/emu-mobile-ffi` (UniFFI facade, `cdylib`) both
  depend on it. One protocol implementation, as S9 requires. The FFI owns a tokio runtime; Kotlin sees a small API:
  `start(dataDir, wrapKey)`, `stop()`, `pairApprove(qr)`, `catalog()`, `download(contentKey, destFd/uri)`,
  `streamUrl(contentKey)` (localhost proxy per S8), `sendPad(frame)`, `sendText(...)`, and **one callback interface
  for events** (progress, peers, path changes). Initialise `ndk-context` from Kotlin (`Application.onCreate`, a tiny
  JNI init exported by the FFI crate) before `start`. Build arm64-v8a + x86_64 (emulator) with cargo-ndk and NDK r28+.
  Device secrets: Android Keystore AES key wraps the netd secrets file (the Android counterpart of R-SAFESTORAGE).
- **Process model.** Endpoint up while the app is visible; **downloads = UIDT jobs** (minSdk below 34 falls back to a
  WorkManager dataSync worker), resumable from the S6 per-chunk state so a stopped job continues. Touch-pad / remote
  sessions = `connectedDevice` FGS only while a session is open. Movie playback = Media3 `MediaSessionService`
  (`mediaPlayback`). No always-on service and no boot start.
- **Local network.** **Target SDK 37** and request `ACCESS_LOCAL_NETWORK` during onboarding with a plain rationale
  ("find and reach your own devices at home"). Without it the app still works away from home through relays, but S8
  streaming and the touch pad are refused (relay path) - say so in the UI. Hold a `WifiManager.MulticastLock` while
  mDNS discovery runs (declare `CHANGE_WIFI_MULTICAST_STATE`). Keep Rust mDNS (`mdns-sd`, iroh mDNS lookup) for
  parity with the desktop; switch to `NsdManager` only if raw multicast proves unreliable on real phones (unverified).
- **minSdk 29 (Android 10) / targetSdk 37** (owner question below). **Distribution:** signed APK from the S13 release
  workflow, installed by `adb install` or the owner's limited-distribution account; Play Store not needed.
- **QR:** Google code scanner, ZXing fallback (as R-QRLIB).
- **Touch-controller path.** Compose touch pad (and any Bluetooth pad held by the phone, read via Android `InputDevice`)
  -> `sendPad(RemotePadFrame)` at 60-120 Hz (cheap JNA call) -> Rust sends a **QUIC datagram** on `emumenu/input/1`
  (latest frame wins, no retries; LAN rule checked when the session opens and on every path change) -> desktop netd.
  **Recommend netd forwards frames straight to the daemon's localhost control socket** (`AttachRemotePad` /
  `RemotePadState` / `DetachRemotePad`, S9) instead of through Node, to save a hop; Node only gets "phone pad attached"
  events for the UI chip. Fallback when the daemon is not running: netd -> Node -> page as menu navigation only.
- **Test harness.** `cargo test -p emu-mobile-ffi` on the host; Android instrumented test on an x86_64 emulator
  talking to a desktop netd on the host at `10.0.2.2` with an explicit address (mDNS does not cross the emulator NAT).

**Not verified.** Exact iroh 1.7 datagram API names; whether hickory/`ndk-context` is touched with n0 DNS off;
`if-addrs`/netwatch behaviour under Android's netlink restrictions; UniFFI async hang report (seen with the n0 artifact,
not with our own crate); 16 KB page rule details; real touch-pad latency on Wi-Fi.

**Sources.** https://developer.android.com/privacy-and-security/local-network-permission ·
https://developer.android.com/develop/background-work/services/fgs/service-types ·
https://developer.android.com/develop/background-work/services/fgs/timeout ·
https://developer.android.com/develop/background-work/background-tasks/data-transfer-options ·
https://developer.android.com/develop/background-work/background-tasks/uidt ·
https://developer.android.com/developer-verification/guides/faq · https://docs.iroh.computer/languages/kotlin ·
https://github.com/Tlaster/iroh-kmp/wiki · https://docs.rs/crate/jffi/0.4.22 ·
https://mozilla.github.io/uniffi-rs/latest/kotlin/gradle.html · https://developers.google.com/ml-kit/code-scanner ·
crates.io API (uniffi, cargo-ndk, jni, iroh; 2026-12-15) · repo `crates/emu-core/Cargo.toml`, `crates/emu-netd/Cargo.toml`.

## R-DOLPHIN-ANDROID: installing Dolphin, opening a game from our storage, versions, input

**Question.** How the phone app gets Dolphin installed, how it hands a downloaded Wii/GameCube file to Dolphin and
starts it, which storage location works for both apps, what Dolphin requires, and how the owner controls the game.

**Findings (Dolphin master source unless noted).**
- **Package `org.dolphinemu.dolphinemu`**, minSdk **24** (Android 7.0), targetSdk 37, **ABIs arm64-v8a and x86_64
  only** (no 32-bit), requires **OpenGL ES 3.0** (`uses-feature glEsVersion 0x00030000`); Vulkan is the other backend
  (memory). Latest release from Dolphin's update API: **2609b** (2026-11-08, hotfix of release 2609). Official
  distribution: Google Play and APKs on dolphin-emu.org/download (memory for Play).
- **Exported activities:** `.ui.main.MainActivity` (MAIN/LAUNCHER, no data filter), `.ui.main.TvMainActivity`,
  `.activities.AppLinkActivity` (VIEW on Dolphin's own scheme). There is **no VIEW/mime filter for game files**, so
  generic "Open with" does not work: use an **explicit intent to MainActivity**.
- **Intent contract** (`utils/StartupHandler.kt` `getGamesFromIntent`, called from `MainActivity.onCreate`), priority:
  1. `intent.clipData` with several content URIs (multi-disc), 2. **`intent.data` = one content URI**,
  3. extra `AutoStartFiles` (String[] raw paths), 4. extra `AutoStartFile` (String raw path). Source comment: content
  URIs are for scoped storage and win over raw paths; raw paths are for old Dolphin versions. MainActivity then calls
  `EmulationActivity.launch(..., fromIntent = true)`, which finishes MainActivity and starts `EmulationActivity` with
  `SelectedGames`. A 2023 bug where intent launches crashed in >50% of cases was fixed in 5.0-19459.
- **Storage.** Dolphin opens content URIs through the ContentResolver (scoped storage). Its own data (saves, NAND,
  settings) stays in Dolphin's directory, so the game file can be read-only.
- **Input** (memory, not re-checked): on-screen touch overlay for GameCube pad and emulated Wii Remote (with Nunchuk /
  Classic Controller layouts), Wii Remote pointer from touch or the gyroscope, and physical Bluetooth/USB gamepads
  mapped in Dolphin's controller settings. Real Wii Remote passthrough is not available on Android. Another app cannot
  inject input into Dolphin without accessibility or root.

**Recommendation (what the code must do).**
- **Install.** The phone app checks `PackageManager` for `org.dolphinemu.dolphinemu` (declare it in `<queries>`); if
  missing, open its Play Store page, with the dolphin-emu.org download page as the link for phones without Play. No
  `REQUEST_INSTALL_PACKAGES`, no mirrored APK. Show "needs a 64-bit phone with OpenGL ES 3.0" when the phone is 32-bit
  only (`Build.SUPPORTED_64_BIT_ABIS` empty).
- **Where games go.** Default `dest: 'app'` = app-specific storage (`getExternalFilesDir("games/wii")`), served to
  Dolphin through our **FileProvider**. Optional `dest: 'saf-folder'` = a folder the owner picks once
  (`ACTION_OPEN_DOCUMENT_TREE`, persisted permission), which the owner can also add to Dolphin's own game list so games
  show up inside Dolphin. Downloads write straight into the destination (temp name, rename after the S6 sha256 check).
  Warn that app-specific storage is removed when our app is uninstalled.
- **Launch.** `Intent(ACTION_MAIN)` with component `org.dolphinemu.dolphinemu/.ui.main.MainActivity`, `data` = the
  content URI (FileProvider or SAF document URI), **`FLAG_GRANT_READ_URI_PERMISSION`**, `FLAG_ACTIVITY_NEW_TASK`; for
  multi-disc games also set `ClipData` with every disc URI (the grant flag covers ClipData items). Do **not** use the
  raw-path extras (scoped storage on the phone, and they are the legacy path). Catch `ActivityNotFoundException` ->
  "Install Dolphin".
- **Risk to test on a device first:** the temporary URI grant is tied to the receiving activity, and MainActivity
  finishes itself right after starting EmulationActivity. It should survive because both run in the same task, but this
  is **unverified**; if the grant is lost, use `Context.grantUriPermission("org.dolphinemu.dolphinemu", uri,
  READ)` before launching (revoke on our app's next start) or the SAF-folder route.
- **Formats.** Hand over the file exactly as stored (ISO, GCM, WBFS, RVZ, CISO, GCZ, WAD, DOL/ELF are Dolphin's usual
  formats, memory); no conversion on the phone (compression tier dropped).
- **Input.** Local play uses Dolphin's own touch overlay or a Bluetooth pad paired to the phone; our app does not try
  to drive Dolphin. Our touch pad (R-MOBILE) is only for the desktop/console over the LAN. Show a one-line tip after
  launch: "Controls: Dolphin menu -> Controller settings".
- **Version check.** Fix-it on the phone shows Dolphin's installed `versionName`; optionally compare with
  `https://dolphin-emu.org/update/latest/beta/` (JSON `shortrev`, `date`; returned `2609b` on 2026-12-15). Nothing
  depends on a minimum beyond "a release with content-URI intent support" (scoped-storage era, 2021+; exact first
  version **unverified**).

**Not verified.** URI grant lifetime after MainActivity finishes; the first Dolphin release that accepts content URIs
in the intent; Play Store availability by region; overlay/controller details (memory); behaviour with SAF URIs from
removable SD cards.

**Sources.** Dolphin master `Source/Android/app/src/main/AndroidManifest.xml`,
`.../utils/StartupHandler.kt`, `.../activities/EmulationActivity.kt`, `Source/Android/app/build.gradle.kts`
(raw.githubusercontent.com, 2026-12-15) · https://dolphin-emu.org/update/latest/beta/ ·
https://bugs.dolphin-emu.org/issues/13237 · https://forums.dolphin-emu.org/Thread-launching-wii-game-through-dolphinemu-with-intent

## Round 4 open questions for the owner

1. **Phone model / Android version?** Recommended: minSdk 29 (Android 10), targetSdk 37. Older phones need a lower
   minSdk and the WorkManager download path only.
2. **Sunshine web UI password:** may the menu store it (encrypted like device keys) so PINs and app entries are handled
   from the menu/phone? Recommended: yes. Alternative: the owner types the PIN in Sunshine's own web page each time.
3. **Windows firewall rule:** may the menu ask once for admin rights to limit Sunshine's ports to private ranges?
   Recommended: yes (Sunshine itself has no LAN-only streaming switch and counts Tailscale as LAN).
4. **Tailscale subnet routing:** does any tailnet device advertise the home subnet or act as an exit node? If yes,
   tailnet clients can reach Sunshine's LAN address; the recommendation is to turn that off or accept a Fix-it warning.
