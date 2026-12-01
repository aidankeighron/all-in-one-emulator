# S8 LAN streaming (movies through the S4 pipeline; games through Sunshine and Moonlight)

Status: not started. Round 4. Builder: [sonnet] for movies and Sunshine setup; **[opus]** for the LAN-only
enforcement and stream transport.
Depends on: S4, S6. Needed by: S9.

## Purpose

Watch a movie or play a game on another of the owner's devices **in the same home**. Streaming never goes over the
internet: servers refuse anything that is not a private-network peer on a direct path. (Downloads away from home are
S6; streaming is not.)

## Decisions

1. **Movie streaming** reuses S4's play plan and `stream.js`, carried over `emumenu/stream/1` (S6 transport,
   authenticated by device keys). The receiving device runs a tiny localhost HTTP proxy that feeds its player (Electron
   `<video>` on a desktop, ExoPlayer/AVPlayer on the phone), so players see a normal URL with Range support.
2. **LAN-only rule** (enforced in netd, not in the UI): a stream request is accepted only if
   - the connection's current path is direct (not relayed), and
   - the peer's remote IP is private: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `fc00::/7`,
     `fe80::/10`. `100.64.0.0/10` (Tailscale/CGNAT) is **not** counted as private.
   - It is re-checked when the path changes; a switch to relay or a public address stops the stream with
     "Streaming only works at home".
   - The old idea of an HTTP stream server on the LAN is not used, so nothing listens on `0.0.0.0` for streaming.
3. **Games**: Sunshine on the host, Moonlight on the client (phone, tablet, laptop). The app:
   - detects Sunshine, offers to install it (S11 setup), and writes an app list entry that starts the menu (and later,
     per-game entries that call the menu's launch API);
   - sets Sunshine to LAN-only where Sunshine allows it (`origin_web_ui_allowed = lan`, UPnP off) and checks the
     firewall does not forward ports; it never suggests port forwarding (exact config keys: R-SUNSHINE);
   - helps pair Moonlight: shows Sunshine's PIN page link, or submits the PIN through Sunshine's local API if that is
     supported and safe (R-SUNSHINE).
4. **Wake and prepare** (from S9): Wake-on-LAN magic packet from a device on the same LAN (MAC recorded in the device
   record extension, opt-in), then `emumenu/control/1` "launch item X" so the game is at its title screen on arrival.

## Files to touch

| Path | Change |
|---|---|
| `crates/emu-netd/` | `emumenu/stream/1` handler with the LAN-only rule; client-side localhost proxy. [opus] |
| `ui/lib/video/stream.js` | allow output to a netd stream sink as well as HTTP. [sonnet] |
| `ui/lib/sunshine.js` | new. Detect, config check/patch with backup, app entries, PIN helper. [sonnet] |
| `ui/server.js` | `/api/stream/*` (start/stop remote playback), `/api/sunshine/*`. |
| `ui/index.html` | "Play on…" / "Watch from…" choices on tiles; Sunshine settings. |
| `test/lan-only.test.js` | pure tests of the address rule; netd integration test that a relayed connection is refused. |
| `test/sunshine-config.test.js` | config patching on fixture files. |

## Acceptance checks

- `test/lan-only.test.js`: every range above accepted, `100.64.1.2`, `8.8.8.8`, `2001:db8::1` refused; a loopback
  netd pair forced through a local relay is refused for streaming but allowed for downloads.
- By hand: a movie plays on the phone on home Wi-Fi with seeking and resume (resume is S3's watch state, synced via S6);
  the same request from mobile data is refused with the plain message; a game streams to the phone with Moonlight
  and a Bluetooth controller attached to the phone.

## Risks

- Sunshine needs the GPU's hardware encoder; behaviour differs between NVIDIA, AMD, Intel and Wayland vs X11
  (R-SUNSHINE).
- Wi-Fi quality decides game streaming quality; recommend 5 GHz or wired for the host.
- Moonlight is a separate app on each client.

## Not in S8

Internet streaming (refused by design), a custom game streaming client (later, only if Moonlight is not enough),
TV apps (deferred).
