# P2 build notes: steps 1-4 (S6 core in netd)

Date: 2026-12-14. Builder: Opus subagent. Branch `claude/ecstatic-planck-s1pec4`, not committed (owner commits).
Step 5 onward (Node queue, UI, tiles) is not started. The spec `P2-s6-device-network.md` was corrected in place
(protocol rules, shapes, control methods, events, error codes); this file records the rest.

## Step 1: iroh 1.7 re-check (what differs from the spec / R-IROH)

- `Endpoint::builder(presets::Minimal)` gives an endpoint with no DNS/pkarr lookup; relay via
  `RelayMode::{Disabled, Default, custom(..)}`. `Builder` is not `Clone` (netd uses a closure to rebuild it).
- Local test relay: `iroh-relay` 1.7 with features `server,test-utils` as a dev-dependency
  (`self_signed_tls_certs_and_config`, `TlsConfig::from_https_listener`); the endpoint trusts it with
  `ca_tls_config(iroh::tls::CaTlsConfig::custom_roots(..))`. "Relay only" = `clear_ip_transports()`.
- Path type: `conn.paths()` selected path `is_relay()` / `is_ip()` and `rtt`. Remote address of an incoming
  connection: `Incoming::remote_addr()` -> `IncomingAddr::{Ip, Relay, Custom}` (used for the L7 per-IP limit; relay
  arrivals are not IP-limited).
- Transport config: `QuicTransportConfig::builder().keep_alive_interval(2 s).max_idle_timeout(10 s)`.
- LAN lookup: `iroh-mdns-address-lookup` 0.6.1, `MdnsAddressLookup::builder().service_name("emumenu")`.
- Tailscale addresses: `if-addrs` 0.15; 100.64.0.0/10, fd7a:115c:a1e0::/48 and interfaces named `tailscale*`.
- `iroh-blobs` not used (README correction: own transfer protocol, JSON frames).

Path types and timings seen (64 MiB, release-ish test build in the container):

| Test | Path | Time |
|---|---|---|
| `tests/iroh_proto.rs` in-process, loopback | direct (ip) | ~0.96 s |
| `tests/iroh_proto.rs` in-process, local relay, IP transports cleared | relay | ~1.3 s |
| `tests/mesh.rs` two netd processes, loopback, catalog + blob/1 | direct | ~1.26 s |
| `tests/mesh.rs` same pair restarted relay-only via local relay (serve list survived restart) | relay | ~2.65 s |

## Steps 2-4: what was built

- `emu-core`: `catalog.rs`, `addrs.rs`, `stateops.rs`, `transfer.rs` (pure, unit-tested); `pair.rs` QR hello 5 s.
- `emu-netd`: `mesh.rs` (sync/1, peers, serve list, catalogs, addrs, state, control), `blob.rs` (blob/1 serve,
  jobs), `settings.rs`, `files.rs`; `net.rs` (transport config, relay setting, mDNS, stable port, Tailscale addrs,
  endpoint restart, L7 limit), `app.rs` (mesh hooks, per-IP pair limit, save on shutdown).
- Node: `ui/lib/devices.js` calls; tests `test/netd-{catalog,state,transfer,pause}.test.js`,
  `test/devices-s6.test.js`, helper `test/netd-mesh.js` (fake random files in temp dirs only).
- L7 from the S5 review fixed (research.md updated).

## Deviations from the spec

1. Dialer speaks first on `sync/1`; acceptor closes 501 "unsupported" for anything but a valid hello. Reason: the
   existing S5 e2e test expects 501 for a member on `sync/1` and must stay unmodified.
2. Step 2 tests are in a new `test/devices-s6.test.js`, not in `netd-client`/`devices-routes` tests (unmodified).
3. The relay-forced 64 MiB run is a Rust test (`tests/mesh.rs`), not Node.
4. netd persists the serve and paths lists (`netd/serve.json`, `netd/paths.json`) so a restart keeps serving.
5. Sources are chosen at job start; a source that appears mid-job is used only after a restart/resume.
6. A third active `transfer.start` returns `busy` (Node's queue holds it), not a netd-side queue.
7. Catalogs are not forwarded; a device must be online to list its catalog (it is the only source anyway).
8. Online = an open link (dead after 12 s silence), not "ping in the last 30 s".
9. `blob/1` `chunks` response also carries `size`; there is no `not-member` error frame (non-members are closed 403).

## Checks run

- `cargo test --workspace`: emu-core 67, emu-netd unit 7, iroh_proto 1, mesh 2, netd e2e 6 (unmodified): all pass.
- `cargo clippy --workspace --all-targets`: no warnings. `cargo build --release -p emu-netd`: ok.
- `npm test`: 534 tests, 534 pass, 0 skipped.
- `node --test test/netd-*.test.js test/devices*.test.js` repeated: one flake found (test asserted B offline right
  after the transfer, before the 12 s link timeout) and fixed by waiting; 6/6 clean runs after the fix.
- `pgrep -fa emu-netd` empty after all runs. `git status`: no target/, keys, tokens or configDir files.

## Next (for the main session)

- P2.5 [sonnet]: `downloads.js` (queue, max 2 active; netd answers `busy` for a third), `netsync.js`
  (`serve.set` with full sha256 only, `state.push`, apply `state.apply` without echo), routes, UI.
- P2.6 [opus]: rerun `cargo test -p emu-netd --test mesh` against the finished code; write owner away-from-home steps.
- Owner check later: relays `off` means away-from-home needs Tailscale or a manual address; `default` is one setting.
