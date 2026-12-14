# S6 Device network (discovery, catalog, transfer, state sync; LAN and away from home)

Status: not started. Round 3. Builder: **[opus]** for transport, connectivity, transfer protocol and sync; [sonnet]
for UI and Node wiring.
Depends on: S5. Needed by: S7, S8, S9, S12.

## Purpose

Every paired device can be a source. Any device lists what the others hold and downloads games, movies (and, in S7,
the keys and firmware vault) from whichever online device has them, on the same LAN or from outside the home. Small
state (marks, last played, watch positions) syncs between devices. There is **no home node or master**; nothing in the
design stops adding a "preferred source" flag later.

## Current state (verified)

- `ui/lib/library.js` is a one-to-one share: host serves `/library/index.json` and `/library/files/<folder>/<file>`
  with Range on `0.0.0.0:8765` over plain HTTP with an access key; the client downloads one game at a time into
  `<romsDir>/<path>.part` and renames when complete (size check only, no hash). `isSafeGamePath` restricts requests to
  `<folder>/<file>` the host would list.
- `server.js` keeps one `download` at a time, a cached remote index (`library-cache.json`), and shows remote games as
  `remote: true` tiles.
- The daemon (`daemon/src/ws.rs`) is a localhost NDJSON/WebSocket control server for controllers; no auth (bound to
  127.0.0.1). It is the pattern to copy for a local control socket, but S6 adds a per-launch token.

## Connectivity decision

### Options compared

| | **iroh (Rust, QUIC, hole punching + relay)** | **libp2p** (js-libp2p in Node or rust-libp2p) | **Require Tailscale / WireGuard** |
|---|---|---|---|
| Works away from home | Yes: direct after hole punching, else through a relay | Yes: DCUtR hole punching, else circuit relay v2 | Yes (Tailscale DERP relays) |
| Infrastructure | Relay servers. n0 (iroh's company) runs free public relays; `iroh-relay` is open source and self-hostable | Relay nodes you must run (public libp2p relays limit data and time per circuit by default) | Tailscale's coordination server and DERP, or self-hosted Headscale |
| Who runs it, cost | Default: n0 public relays, free, no SLA. Self-host: a small VPS (about $4-6/month) plus a domain; TLS via ACME | You, a VPS | Tailscale free personal plan, or you (Headscale VPS) |
| Account | None | None | A Tailscale account (Google/GitHub/etc. sign-in) on every device |
| Privacy | End-to-end encrypted QUIC; the relay sees device ids, IPs, timing and sizes. Turn off iroh's DNS discovery so device ids are not published | Similar; more peer metadata on shared DHTs if used | Tailscale sees device list and IPs, not traffic |
| Pairing UX | Our own QR/code (S5); device id = iroh node id | Our own | Install app + sign in on each device, then pair in our app too |
| Desktop integration | Rust sidecar `emu-netd` (precedent: `daemon/` sidecar and `scripts/build-daemon.js`) | Node in-process (js) or sidecar (rust) | Nothing; plain TCP to tailnet IPs |
| Phone integration | Same Rust core through UniFFI (Kotlin/Swift) | js-libp2p in a phone app is poor; rust-libp2p via FFI | Tailscale app; iOS allows one VPN at a time |
| Big downloads through relay | Possible but slow and may hit relay rate limits; self-host for heavy use | Default relay limits make it unusable for GB files | Fine (DERP is slow too, but no hard limits stated; unverified) |

### Recommendation

**iroh in a Rust sidecar (`crates/emu-netd`) sharing `crates/emu-core` with the phone app.** Reasons: device key =
transport identity (S5 fits naturally), hole punching with relay fallback built in, QUIC streams and datagrams for
transfers, streaming and controller input, and one implementation for desktop, headless and phone.

- Relays (corrected, owner Q1, Round 3): default **off** (LAN + manual/Tailscale addresses; netd advertises its own
  Tailscale addresses). Setting "Relay servers": `off` | `default` (n0's public relays) | the owner's own `iroh-relay`
  URL(s); switching needs no re-pairing. Recommend self-hosting before relying on away-from-home downloads of big files.
- Discovery: LAN via mDNS (iroh's local discovery); away from home via the addresses each device last advertised to the
  group (node id + home relay URL + last direct addresses, gossiped in the signed sync channel). iroh's public DNS/pkarr
  discovery stays off.
- **Fallback** (if iroh proves unsuitable in research, or for owners who already use it): Tailscale/WireGuard as the
  path, with our own authentication on top. In iroh mode this needs no code: iroh also tries direct addresses, and a
  tailnet address is just another direct address. A manual "add an address" field covers it.

Research items before building (R-IROH): current iroh version and API stability (1.0 or not), n0 relay terms and
rate limits, `iroh-blobs` status for verified resumable multi-source transfers, Windows and Android builds, binary size,
mobile battery use. If `iroh-blobs` is not usable, the custom protocol below is used as written.

## Architecture

```
ui/server.js  --(localhost TCP, NDJSON, per-launch token)-->  emu-netd (Rust, tokio, iroh)
                                                                 |-- emu-core (identity, group, catalog, sync, transfer)
                                                                 '-- reads library files by item id from paths Node registers
```

- Node owns the library (S0 items) and tells netd which items are servable: `serve.set([{ itemId, contentKey, sha256,
  size, absPath, ... }])`. netd serves only those, never arbitrary paths.
- netd owns all networking and crypto. Node's HTTP server stays on 127.0.0.1.
- ALPNs: `emumenu/pair/1`, `emumenu/sync/1`, `emumenu/blob/1`, `emumenu/vault/1` (S7), `emumenu/stream/1` (S8),
  `emumenu/input/1` and `emumenu/control/1` (S9).

## Protocols

### Sync (`emumenu/sync/1`)

On connect: exchange group heads (S5 ops), then catalog generations, then state op vectors. Messages are length-prefixed
CBOR (or JSON; decided in R-IROH notes).

```ts
type Catalog = {
  schemaVersion: 1; deviceId: string; generation: number;     // bumps on change
  items: CatalogItem[];
  sig: string;                                                 // device signature over canonical form
};
type CatalogItem = {
  contentKey: string; sha256: string | null; size: number;
  kind: 'game' | 'movie' | 'episode'; categoryId: string; title: string;
  game?: { emulator: string; console: string; fileName: string };      // fileName: base name only, never a path
  media?: { show?: string; season?: number; episode?: number; year?: number; fileName: string };
};
type StateOp = {                                               // last-writer-wins per (contentKey, field)
  contentKey: string; field: 'mark' | 'lastPlayedAt' | 'watch';
  value: unknown; hlc: string; by: string;
};
type SyncVector = { [deviceId: string]: string };              // highest HLC seen from each device
```

- Catalog items only come from S0 items; the keys/firmware vault is never in a catalog.
- State: each device keeps an append log of its own `StateOp`s; peers fetch ops newer than their vector. Merge = highest
  HLC wins per (contentKey, field). Marks and last played map onto S0 items by content key on each device.

### Transfer (`emumenu/blob/1`)

Preferred: `iroh-blobs` (BLAKE3 verified streaming, resumable, can fetch from several providers). netd computes BLAKE3
outboards for served items on first offer and caches them under `<configDir>/netd/outboards/`.

Fallback custom protocol (if `iroh-blobs` is unsuitable):
- `GET { sha256, offset, length }` -> raw bytes on one QUIC stream; chunk size 8 MiB.
- Receiver writes to `<dest>.part` plus a sidecar `<dest>.part.json` `{ sha256, size, chunks: bitset, sources }`.
- Several sources at once (up to 3 devices, chunk-level).
- At the end the full sha256 must match the catalog's `sha256` (S0 full hash, computed on the source before offering
  for download) or the file is discarded; then rename into place via S2's `safemove` placement rules.

Common rules: disk-space check before starting (keep 200 MB margin as today); one or two downloads at a time, the rest
queued; **all transfers pause while a game runs on either side** unless the owner turns that off; a source going
offline mid-download continues from another source or waits; resumes across restarts.

### Download queue (Node side)

```ts
type DownloadJob = {
  id: string; contentKey: string; sha256: string; size: number; title: string;
  dest: { root: 'games' | 'media'; path: string };
  state: 'queued' | 'connecting' | 'downloading' | 'verifying' | 'done' | 'paused' | 'failed' | 'cancelled';
  received: number; bytesPerSec: number; sources: string[]; message?: string; priority: number; // "Watch tonight" = front
};
```

Stored in `<configDir>/downloads.json` (schemaVersion 1).

## Files to touch

| Path | Change |
|---|---|
| `crates/emu-netd/` | new: iroh endpoint, ALPN handlers, local control socket with token, LAN discovery. [opus] |
| `crates/emu-core/` | add `catalog`, `stateops`, `transfer` modules. [opus] |
| `ui/lib/devices.js` | grows: spawn and supervise netd (restart with backoff, like `daemon-lifecycle.js` does for the controller daemon), catalog and queue calls, events. [sonnet] |
| `ui/lib/downloads.js` | new: queue persistence and UI state. [sonnet] |
| `ui/server.js` | `/api/devices/*` and `/api/downloads/*`; `/api/games` shows "on Laptop (online)" and "available from other devices" tiles instead of the single remote index; remove the old remote tiles only after S6 acceptance passes. [sonnet] |
| `ui/lib/library.js` | untouched until S6 passes; then the old key share is hidden behind "Legacy sharing" in Settings for one release, then removed (S11 cleanup item). |
| `ui/index.html` | Downloads screen, source badges, settings: relays, "pause transfers while playing", manual addresses. [sonnet] |
| `scripts/build-netd.js` | from S5. |
| `test/netd-*.test.js` | Node tests that spawn 2-3 netd processes on loopback. Rust tests in the crates. |

## Implementation steps

1. [opus] R-IROH research; prototype two netd processes exchanging a file over loopback and through a relay.
2. [opus] Local control socket and Node supervisor.
3. [opus] Sync protocol: group gossip (S5 ops), catalog exchange, state ops.
4. [opus] Transfer: iroh-blobs integration or the fallback protocol; multi-source; resume; verify.
5. [sonnet] Download queue, UI, settings.
6. [opus] Away-from-home test: one device on a phone hotspot, one at home; record which path was used (direct/relay).
7. [sonnet] Migrate the UI from the single remote index to the device catalog; keep `test/server-library.test.js`
   passing until the legacy share is removed.
8. Commit per step; final `S6: device mesh, catalog, transfers, state sync`.

## Acceptance checks

- `test/netd-catalog.test.js`: three loopback devices in one group list each other's items; a non-member sees nothing.
- `test/netd-transfer.test.js`: a 64 MiB random file downloads from device B; cancel at 50 %, resume finishes; a
  corrupted source (byte flipped after hashing) fails verification and the file is not placed; with the source killed
  mid-way and a second source present, the download completes from the second.
- `test/netd-state.test.js`: a mark set on A appears on B; concurrent changes resolve by HLC; a device with its clock
  10 minutes fast does not win forever (HLC catches up).
- `test/netd-pause.test.js`: transfers pause while `isGameRunning()` reports true.
- By hand: a 6 GB game downloads at home over LAN (direct path), and again with the receiver on mobile data (direct or
  relay; note which and the speed).

## Risks

- Hole punching fails on some carrier NATs; relay speed then limits big downloads. Self-hosted relay recommended.
- Laptops sleep: show "offline" quickly (connection timeout 5 s), never hang the UI.
- A Rust sidecar adds a build per platform (Linux, Windows, later Android). Keep `daemon/` separate; do not merge crates.
- iroh API churn (R-IROH).

## Not in S6

Hub, invites, quotas, admin app (dropped). Home node (not designed now; a `preferredSource` flag can be added later).
LAN streaming (S8).

(P5 drive: see the S5 spec, "P5 browser drive". Keys screen opened with no errors; nothing real imported.)
