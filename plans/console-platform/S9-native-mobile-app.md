# S9 Native mobile app

Status: not started. Round 4. Builder: **[opus]** for the shared core bindings, background transfers, local-network
permissions and phone-as-controller input path; [sonnet] for screens.
Depends on: S5, S6, S8 (and S3/S4 for movies). Platform: **open question** (README Q1; recommendation: Android first).

## Purpose

A native phone app (not only a web page) that:

1. **Approves new devices** by scanning their QR (S5 flow A). This is the main pairing path.
2. **Downloads movies and Wii games** from the owner's devices, at home or away (S6), and **plays movies** offline.
3. **Streams** movies from a home device on the LAN (S8) and launches Moonlight for games.
4. Works as a **controller** (touch pad) and a **keyboard** for a desktop/console device on the LAN.
5. **Browses and remote-controls** the library: start a game or movie on a chosen device, see downloads.

## Platform facts (to confirm in research R-MOBILE; stated as currently understood)

| | Android | iOS |
|---|---|---|
| Install | Sideload APK or Play Store; no fee to sideload | App Store or TestFlight; Apple developer account (about $99/year); EU alternative distribution exists |
| Play Wii/GameCube games on the phone | Possible: Dolphin has an official Android app; our app stores the game where Dolphin can open it (a user-chosen folder via the Storage Access Framework) and can open it in Dolphin with an intent (R-DOLPHIN-ANDROID) | Not possible with stock iOS (no JIT for third-party apps; no official Dolphin). Store only. |
| Switch games on the phone | No official Ryujinx for Android; unofficial forks exist. Out of scope. | No. |
| Long background downloads over our own protocol | Foreground service with a progress notification keeps them running | Limited: background URLSession only handles HTTP(S) transfers it performs itself; a custom QUIC transfer runs only while the app is open or in short background windows. Big downloads need the app open (screen can lock with a background audio/"processing" task, but that is fragile). R-IOS-BG |
| Movie playback | Media3/ExoPlayer plays MKV, H.264/HEVC, AAC, AC-3/E-AC-3 (device-dependent), SRT/ASS subtitles | AVPlayer: MP4/MOV with H.264/HEVC + AAC/AC-3/E-AC-3; no MKV; so downloads use S4's phone-ready copy, or embed VLCKit (larger app) |
| LAN discovery | mDNS works; needs `CHANGE_WIFI_MULTICAST_STATE` and a multicast lock | Local Network permission prompt; `NSLocalNetworkUsageDescription` and `NSBonjourServices` must list our service types |
| Phone as a Bluetooth-pad bridge | Possible | Possible for MFi/Xbox/PS pads via GameController framework |

**Recommendation**: Android first (the owner can play Wii games locally with Dolphin, downloads run in the background,
no fee). Keep the protocol core platform-independent so iOS is a UI project later.

## Architecture

- `crates/emu-core` (identity, group, pairing, catalog, sync, transfer, vault) + iroh, compiled for Android (and later
  iOS) and exposed through **UniFFI** in a new crate `crates/emu-mobile-ffi`. Same code as the desktop netd: no second
  implementation of the protocol.
- Android UI: Kotlin + Jetpack Compose, Media3 for playback, CameraX + ML Kit (or ZXing) for QR scanning, a
  foreground service for transfers. Lives in a new top-level folder `mobile/android/`.
- iOS (later): Swift + SwiftUI over the same FFI in `mobile/ios/`.
- The phone app is a full group member (`kind: 'phone'`). It can be the device that founds the group.

## Phone as controller and keyboard

- Input goes phone -> `emumenu/input/1` (QUIC datagrams, LAN-only rule from S8) -> desktop netd -> Node ->
  controller daemon. **The controller daemon has no network input source today**: its commands
  (`daemon/src/protocol.rs` `DaemonCommand`) are `AssignController`, `UnassignController`, `SwapSlots`,
  `SetJoyConMode`, `AutoAssign`, `QueryState`, `Shutdown`, and `router.rs` only handles SDL controllers. S9 adds:
  - `DaemonCommand::AttachRemotePad { id, name }`, `RemotePadState { id, buttons: u32, axes: [i16; 6] }`,
    `DetachRemotePad { id }`, routed like any controller into a virtual slot. [opus] (Touches `daemon/src/protocol.rs`,
    `router.rs`, `main.rs`; keep every existing daemon test passing.)
  - When the daemon is not running, remote pad input is only usable in the menu (not in games); say so in the UI.
- Keyboard: phone sends text to the focused text field of the menu (`/api/remote-text` server-sent event to the
  renderer, which inserts into the active on-screen keyboard buffer: the password box `pw`, the sheet keyboard, Wi-Fi,
  TMDB key). Only from member devices, LAN-only.

## Data shapes

```ts
type RemoteCommand =                                // emumenu/control/1, members only, LAN-only by default
  | { cmd: 'launch'; itemId: string; slot?: string }
  | { cmd: 'play'; contentKey: string; positionSec?: number }
  | { cmd: 'wake' }                                 // sent as a WoL packet, not over QUIC
  | { cmd: 'text'; text: string; submit: boolean }
  | { cmd: 'nav'; button: 'a' | 'b' | 'x' | 'y' | 'up' | 'down' | 'left' | 'right' | 'lb' | 'rb' | 'lt' | 'rt' | 'start' };
type RemotePadFrame = { seq: number; buttons: number; axes: [number, number, number, number, number, number] }; // 60-120 Hz datagrams
type PhoneDownload = { contentKey: string; kind: 'movie' | 'episode' | 'game'; variant: 'original' | 'phone-ready'; dest: 'app' | 'saf-folder' };
```

## Files to touch

| Path | Change |
|---|---|
| `crates/emu-mobile-ffi/` | new UniFFI crate. [opus] |
| `mobile/android/` | new Android project. [sonnet] screens, [opus] service/permissions/FFI glue |
| `daemon/src/protocol.rs`, `router.rs`, `main.rs` | remote pad commands. [opus] |
| `ui/lib/daemon-bridge.js` | send the new commands. [sonnet] |
| `ui/server.js`, `ui/index.html` | remote text, remote launch handling, "Phone connected" chip. [sonnet] |
| `scripts/build-mobile.js` | new, optional helper; Android builds use Gradle. |

## Acceptance checks

- `cargo test -p emu-mobile-ffi` and an Android instrumented test that pairs with a loopback desktop netd (R-MOBILE
  decides the harness).
- Daemon: `cargo test` in `daemon/` passes including new tests for remote pad attach/state/detach; existing
  `test/daemon-bridge.test.js` and `test/daemon-lifecycle.test.js` pass.
- By hand: phone scans the TV QR and approves; downloads a movie at home and away; plays it offline with resume; on
  Android downloads a Wii game and opens it in Dolphin (if the owner chose "play locally", Q2); types the Wi-Fi password
  on the console from the phone; drives the menu and a Wii game with the touch pad on home Wi-Fi.

## Risks

- iOS background transfer limits (R-IOS-BG) and App Store review of an app that downloads games: keep wording
  generic ("your files from your devices").
- UniFFI + iroh on Android: build size and NDK setup (R-MOBILE).
- Touch-pad latency over Wi-Fi: datagrams, no retries, latest frame wins.

## Not in S9

A PWA as the main client (superseded by the native app; the menu server stays on 127.0.0.1), TV apps (deferred),
Switch emulation on the phone.
