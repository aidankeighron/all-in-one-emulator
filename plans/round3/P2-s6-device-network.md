# P2 S6: device network (addresses, catalog, transfers, state sync; LAN and away)

Design record: [`plans/console-platform/S6-device-network.md`](../console-platform/S6-device-network.md) (purpose,
connectivity choice, protocols, `Catalog`/`CatalogItem`/`StateOp`/`DownloadJob` shapes, acceptance). Corrections in
[README.md](README.md) apply (own transfer protocol, JSON frames, lazy start, netd owns merge state).
Research: `research.md` R-IROH. Needs P1 committed. Commit: `S6: device mesh, catalog, transfers, state sync`.

Rules: `ui/lib/library.js` and `test/server-library.test.js` stay unchanged in this piece (retired in P4 after this
piece's acceptance passes); nothing serves a path Node did not register; the vault is never in a catalog; transfers
pause while a game runs (unless the owner turns that off).

## Files

| Path | New/changed | What | Builder |
|---|---|---|---|
| `crates/emu-core/src/catalog.rs` | new | build/sign/verify `Catalog`, validate items (base names only, sizes, kinds), generation compare | [opus] |
| `crates/emu-core/src/stateops.rs` | new | own op log, `SyncVector`, LWW table per `(contentKey, field)`, merge returning winners | [opus] |
| `crates/emu-core/src/transfer.rs` | new | chunk plan (8 MiB), `.part.json` sidecar codec, bitset, source scheduling (max 3), chunk-hash check | [opus] |
| `crates/emu-core/src/addrs.rs` | new | signed `AddrInfo` (relay URL, direct addrs, manual addrs, at) | [opus] |
| `crates/emu-netd/src/{mesh,blob,settings,files}.rs` | new | as built: `mesh.rs` = `sync/1`, peer manager (dial members, 5 s timeout, backoff, path type), serve list, catalogs, addrs, state, control methods; `blob.rs` = `blob/1` serve + transfer jobs; `settings.rs`; `files.rs` (private atomic JSON writes). mDNS lookup is wired in `net.rs` | [opus] |
| `ui/lib/devices.js` | changed | S6 calls: `serveSet`, `catalog`, `peers`, `transfer*`, `statePush`, `settings`, `gameRunning`; events | [sonnet] |
| `ui/lib/downloads.js` | new | queue (`<configDir>/downloads.json`, schemaVersion 1), 1-2 active, priority, persistence, dest path rules, placement after verify | [sonnet] |
| `ui/lib/netsync.js` | new | glue: items -> `serve.set` (only items with full `sha256`; queue full hashes for the rest), itemstate changes -> `state.push`, `state.apply` -> itemstate | [sonnet] |
| `ui/lib/itemstate.js` | changed | optional `onChange({ contentKey, field, value })` callback and `apply*` methods that do not call it (additive; `test/itemstate.test.js` unmodified and green) | [sonnet] |
| `ui/lib/devices-routes.js` | changed | `/api/devices/peers`, `/api/devices/catalog`, `/api/devices/settings`, `/api/downloads/*` | [sonnet] |
| `ui/server.js` | changed | wire netsync + downloads; `/api/games` adds "available from my devices" tiles; game start/stop -> `game.running` | [sonnet] |
| `ui/assets/downloadsui.js` | new | Downloads screen (queue, progress, speed, source names, pause/cancel/"watch tonight" = front) | [sonnet] |
| `ui/assets/devicesui.js` | changed | per-device online/offline + path (direct/relay) + last seen; settings: relays, pause while playing, manual addresses | [sonnet] |
| `ui/index.html` | changed | source badges on tiles ("on Laptop", "Laptop offline"), A on a remote tile -> "Download from my devices" | [sonnet] |
| `test/netd-catalog.test.js`, `test/netd-transfer.test.js`, `test/netd-state.test.js`, `test/netd-pause.test.js` | new | real netd x2-3 in test mode (skip when unbuilt) | [opus] |
| `test/downloads.test.js`, `test/netsync.test.js` | new | pure Node with a fake devices facade | [sonnet] |

## Data shapes (additions to the S6 spec)

```ts
// Node -> netd
type ServeItem = { itemId: string; contentKey: string; sha256: string; size: number; absPath: string;
                   kind: 'game' | 'movie' | 'episode'; categoryId: string; title: string;
                   game?: { emulator: string; console: string; fileName: string };
                   media?: { show?: string; season?: number; episode?: number; year?: number; fileName: string } };
// paths.set: the only roots netd may write into (ROMs dir, media dir); dest files must be inside one
type PathsSet = { roots: string[] };

// netd -> Node: merged view
type RemoteEntry = { contentKey: string; sha256: string; size: number; kind: string; categoryId: string; title: string;
                     game?: object; media?: object;
                     sources: { deviceId: string; name: string; online: boolean }[] };
type Peer = { deviceId: string; name: string; platform: string; online: boolean;
              path: 'direct' | 'relay' | 'none'; rttMs?: number; lastSeenAt?: number; catalogGeneration?: number; error?: string };

// Settings (netd keeps <configDir>/netd/settings.json; Node shows them)
type NetSettings = { relays: 'default' | 'off' | string[] /* https URLs, max 8; default 'off' */;
                     manualAddrs: string[] /* 'ip' or 'ip:port', max 16; no host names */; pauseWhilePlaying: boolean /* default true */ };
// settings.json also keeps `port` (stable UDP port, chosen on first start).

// blob/1 frames
type BlobReq   = { t: 'chunks'; sha256: string } | { t: 'get'; sha256: string; offset: number; length: number };
type BlobRes   = { t: 'chunks'; chunkSize: 8388608; size: number; hashes: string[] } // sha256 hex per chunk, cached in <configDir>/netd/chunks/<sha256>.json
               | { t: 'data'; length: number }                           // followed by `length` raw bytes on the same stream
               | { t: 'error'; code: 'unknown' | 'busy' | 'paused' };    // non-members never get a stream (connection closed 403)
// Hashing the chunk list also checks the full sha256; a mismatch unserves the item. `chunks` is refused while paused too.

// <partPath>.json, i.e. <dest>.part.json (next to <dest>.part)
type PartFile = { schemaVersion: 1; sha256: string; size: number; chunkSize: number; have: string /* b64 bitset */;
                  chunkHashes: string[]; sources: string[]; badSources: string[] };
```

Node `DownloadJob` is the S6 spec shape plus `{ partPath: string, finalPath: string }`.

Dest rules (Node, `downloads.js`): games -> `<romsDir>/<folder for console>/<fileName>` where `fileName` passes
the same checks as `library.isSafeGamePath` (base name, allowed extension for that folder; copy the logic using
`roms.folderMap`, do not import `library.js`, which P4/Round 5 retire); movies -> importer layout
`<mediaDir>/Movies/<Title (Year)>/<fileName>`; episodes -> `<mediaDir>/Series/<Show>/Season NN/<fileName>` (reuse the
importer's layout helpers from `ui/lib/importer/`, import only). Never overwrite: if the final name exists with the same
sha256 the job is `done`, else the job fails with "a different file already has this name". Disk space: size + 200 MB.

## Protocol rules (netd)

- `sync/1` on connect (as built): the **dialer speaks first** with `{ t: 'hello', groupId, heads, gen, haveGen,
  vector, addrs }`; the acceptor checks it (member, same group) before sending anything, and closes with 501
  "unsupported" if the first frame is not a valid hello (keeps the S5 e2e test unmodified). Then both push what the
  other lacks: `{ t: 'ops', ops }` (all group ops when heads differ), `{ t: 'catalog', page }` (own catalog only, pages
  of 200 items, signature over the whole catalog, reassembled in order), `{ t: 'state', ops, vector? }` (delta pages of
  200, vector on the last page), `{ t: 'addrs', addrs }`, `ping`/`pong` every 3 s. One link per peer pair (duplicate:
  keep the one dialed by the lower device id, close the other 409). Catalog generation = max(prev + 1, wall ms).
  Catalogs are not forwarded: each device sends only its own. Max catalog 50,000 items.
- A device learning a `remove` closes all connections to the removed device at once and drops its catalog and addrs.
- Away from home: dial by endpoint id with the last known `AddrInfo` (relay URL only when relays are on + direct +
  manual + own Tailscale addresses); LAN via `iroh-mdns-address-lookup` (service name `emumenu`); n0 DNS/pkarr off;
  netd keeps a stable UDP port. Online = an open link; a link with nothing received for 12 s is dropped (QUIC idle
  10 s, keep-alive 2 s); connect timeout 5 s; offline peers retried with backoff (5 s .. 5 min). Own `AddrInfo` is
  refreshed every 10 s and re-gossiped when it changes. Changing `relays` restarts the endpoint, no re-pairing.
- Transfers: up to 2 active jobs (a third `transfer.start` gets `busy`; Node queues); per job up to 3 sources; a
  chunk failing its hash marks that source bad for the job and the chunk is fetched elsewhere; all done -> full sha256
  check -> event `transfer.done { jobId, sha256, partPath, size }` and Node renames `.part` to the final path (same
  folder, same volume). No good source left: `failed` with `bad_source`, `.part` and `.part.json` deleted. Full-hash
  mismatch: `verify_failed`, same cleanup. Other codes: `no_source`, `io`, `bad_path` (partPath must end in `.part` and
  sit inside a `paths.set` root, checked on the canonical parent). `transfer.start` with the same jobId is idempotent
  and resumes from the sidecar after a restart (`resumedFrom` in `transfer.list`). Sources are picked at start; new
  sources are not added mid-job.
- Pause: `game.running { on }` from Node (from `onGameState` / `isGameRunning()`); when on and `pauseWhilePlaying`,
  netd stops fetching **and** answers `get`/`chunks` with `paused` (the other side waits and retries); event
  `transfer.paused { on }`.
- Control methods (as built): `paths.set`, `serve.set`, `serve.list`, `settings.get/set`, `game.running`,
  `peers.list`, `catalog.list` (merged by sha256, with sources), `catalog.mine`, `state.push`, `state.all`,
  `transfer.start/cancel {discard}/list/forget`. Events: `peers.changed`, `catalog.changed`, `state.apply`,
  `transfer.progress/done/failed/paused`. Serve and paths lists persist in `<configDir>/netd/`.
- StateOp `value` is signed as its JSON text (floats allowed). Test-mode env (only with `EMU_NETD_TEST_LAN_DIR`):
  `EMU_NETD_TEST_CLOCK_OFFSET_MS`, `EMU_NETD_TEST_RELAY_URL`, `EMU_NETD_TEST_RELAY_CA` (DER), `EMU_NETD_TEST_RELAY_ONLY=1`.
- S5 review L7 (as built): per-IP limit on `pair/1`, 5 failed/timed-out pre-binding attempts per 60 s, then closed
  "busy" without touching the session; QR-mode hello wait 5 s.
- Serving reads only `absPath` of registered items, opened read-only, and re-checks size + mtime before serving
  (changed file -> removed from the catalog until Node re-registers it).

## Steps

1. [opus] **Prototype + R-IROH re-check.** Read docs.rs for iroh 1.7 (builder without DNS/pkarr, relay modes, adding
   addresses, path type) and `iroh-mdns-address-lookup` 0.6; write what differs from this spec into the HANDOFF notes.
   Two netd exchange a 64 MiB file over loopback, then again forced through a local test relay (iroh `test-utils` or
   `iroh-relay --dev`, never n0's relays). Record path types seen. Throw-away code may stay as a Rust test.
2. [opus] **Supervisor/control additions**: `paths.set`, `serve.set`, `settings.get/set`, `game.running`, `peers.list`,
   events `peers.changed`. Node `devices.js` gains the calls. Tests in `test/devices-s6.test.js` (as built).
3. [opus] **Sync**: group gossip (S5 ops over `sync/1`), signed catalogs, `AddrInfo` gossip, state ops + `state.apply`.
   Tests: `test/netd-catalog.test.js` (three devices list each other's items; a non-member sees nothing; a removed
   device's catalog disappears from the others), `test/netd-state.test.js` (mark on A appears on B; concurrent changes
   resolve by HLC; device with clock 10 min fast (`EMU_NETD_TEST_CLOCK_OFFSET_MS`, test mode only) does not win forever).
   Rust unit tests for `catalog`, `stateops`, `addrs`.
4. [opus] **Transfer**: `blob/1`, chunk lists, `.part` + sidecar, multi-source, resume across restarts, verify.
   Tests: `test/netd-transfer.test.js` (64 MiB random file from B; cancel at 50 % then resume finishes; a byte flipped
   in the source after hashing -> chunk check fails, no other source -> job failed and nothing placed; source killed
   midway with a second source present -> completes from the second), `test/netd-pause.test.js`.
5. [sonnet] **Queue + UI**: `downloads.js`, `netsync.js`, `itemstate` hook, routes, Downloads screen, tile badges,
   device list details, Settings (relays default `off` per owner Q1: Tailscale/manual addresses first, n0 relays one setting later; netd also advertises its Tailscale addresses, `pauseWhilePlaying` default on, manual addresses).
   Tests: `downloads.test.js` (persistence, priority, max 2 active, dest rules, never overwrite, disk space),
   `netsync.test.js` (only hashed items served; full-hash queue asked for the rest; `state.apply` does not echo back).
6. [opus] **Away-from-home check (owner-assisted)**: cannot be done in the container. Write the exact steps into the
   HANDOFF owner checks (phone hotspot + home PC; record path type and speed). In the container, run the relay-forced
   loopback test from step 1 again against the finished code.
7. [sonnet] **Migrate tiles**: `/api/games` shows remote items from `devices.catalog()` (`remote: true`, `sources`)
   next to the old single-remote tiles (keep both until P4 retires the old one; when both offer the same `sha256` show
   only the device tile). `test/server-library.test.js` and all other tests pass unmodified.
8. [sonnet] S6 spec "As built", tick HANDOFFs, commit `S6: device mesh, catalog, transfers, state sync`.

## Acceptance checks

- The four `test/netd-*.test.js` files of this piece pass with the built binary; `npm test` green; `cargo test --workspace` green.
- A non-member sees no catalog, no addrs, no group name; a removed device is cut off within one sync round.
- A download never writes outside a registered root and never overwrites a different file.
- With a game running (fake `isGameRunning`), no bytes move; after it stops the job resumes by itself.
- `/api/games` with two paired test servers shows the other device's game as a remote tile with its source name.
- By hand (owner): 6 GB game over LAN (direct), and with the receiver on mobile data (direct or relay; note which and speed).

## As built

Built 2026-12-14. `npm test` 546 pass (488 before Round 3), `cargo test --workspace` green.
Steps 5 and 7 (Node): `ui/lib/downloads.js` (queue in `<configDir>/downloads.json`, max 2 active, never overwrites a different
file, dest folder comes from the local emulator manifest and never from the other device, `.part` renamed after netd's verify),
`ui/lib/netsync.js` (serve only items with a full sha256 and queue hashing for the rest; marks/last played/watch positions
pushed by content key; `state.apply` applied without echo), `itemstate.js` gained `onChange` + `apply*` (additive; existing test
unmodified), routes in `devices-routes.js` (`/api/devices/{peers,catalog,settings}`, `/api/downloads/*`), `ui/assets/downloadsui.js`
(Downloads overlay, opened from Settings -> System and after a download starts), tile badge ("on Laptop", "Laptop is offline"),
My devices shows online/path/last seen and the Away-from-home settings. `/api/games` adds device tiles for games and movies
(episodes later) only when netd is already running; an old remote tile with the same console + file name is dropped.
Deviations: game running is sent to netd by a 3 s poll in `server.js` (not from `onGameState`) so every path that starts or ends a game is covered;
the browser drive (P5) exercises the screens. Step 6 (away from home) is owner-only: see HANDOFF "Owner-only checks" 2.
Steps 1-4: see [P2-build-notes-steps1-4.md](P2-build-notes-steps1-4.md)
(iroh API differences, path types seen, timings, deviations).
