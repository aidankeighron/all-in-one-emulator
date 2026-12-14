# Round 3 handoff checklist

The resume point. Read [README.md](README.md) once (current state, decisions, corrections, open questions), then work
down this list in order. Each piece's spec has the files, data shapes, steps and acceptance checks. A fresh session
needs nothing else.

## Rules

- Follow the owner's model routing (`~/.claude/CLAUDE.md`): you (Sonnet) do the work; **[opus]** items go to an Opus
  subagent with: the spec file, the step number, the files involved, what was tried, and "done" = that step's
  acceptance/verify lines. Ask for a reply of about 12 lines (longer notes in a markdown file it points to). Verify its
  result yourself (run the verify command) before ticking. At most 2 subagents at a time; do not delegate small work.
- **[opus] = all Rust (crates/*), anything touching sockets, crypto, identity, tokens or key material** (`netd/client.js`,
  `netd/supervisor.js`, the Electron wrap key, `release.yml`, the security reviews). [sonnet] = Node glue, routes, UI,
  `keys.js` file handling, tests of pure Node code.
- Tick `[x]` when an item is finished **and verified**; write one line under it if anything was surprising (test counts,
  a deviation, a correction). Also tick the matching Round 3 line in `plans/console-platform/HANDOFF.md`.
- **Commit once per system**: `S5: ...`, `S6: ...`, `S7: ...`, `S11: ...` (P5 fixes use the prefix of the files they
  touch), ending with the attribution lines the session gives. Plan/doc-only commits use `Plan: ...`.
- **Stay on the current branch.** Do not merge to `master`, push, or open a PR unless the owner asks in this session.
- Tests run **locally**: `npm test` and `cargo test --workspace`. Do not add tests or a test job to any workflow.
- **Never commit**: key files (`*.keys`), firmware (`*.nca`, firmware zips), games, movies, `<configDir>` contents,
  device secrets files (`device.json`, `wrap.bin`), control tokens, `node_modules`, `ui/bin`, `dist`, `target/`,
  `cloud-token.txt`, Playwright browsers, drive scripts. Tests generate fakes (random hex, random bytes) in temp dirs.
  Before each commit: `git status --short` and `git diff --cached --stat`; anything unexpected -> unstage it.
- The project **never ships, hosts, indexes or links** games, keys, firmware or movies. No URL fields for keys/firmware.
- **Sockets**: `ui/server.js` keeps `server.listen(port, '127.0.0.1')` and `allowed(req)` unchanged; netd's control
  socket binds `127.0.0.1` only and needs the token; only netd's iroh endpoint faces the network (members only).
- **Keys and firmware move only between paired devices, encrypted** (`emumenu/vault/1`, sealed to the receiver).
- Keep every existing test passing **unmodified**, except `test/itemstate.test.js` in P4 step 4 and only with the
  owner's OK. New Node tests that need the netd binary skip with a message when it is not built.
- If a spec is wrong about the code, fix it in the same commit (round3 spec and the console-platform spec) and add a
  line under the item here.

## Verify commands

| What | Command |
|---|---|
| Install | `npm ci` |
| All Node tests | `npm test` (baseline 488 pass, 0 fail) |
| One file | `node --test test/<name>.test.js` |
| Rust (workspace) | `cargo test --workspace` (repo root; after P1 step 2) |
| One crate | `cargo test -p emu-core` / `cargo test -p emu-netd` |
| Daemon still separate | `cd daemon && cargo metadata --no-deps --format-version 1 >/dev/null && cargo test` |
| Build netd | `npm run build:netd` (release, to `ui/bin/`) or `cargo build -p emu-netd --features test-lan` (dev/tests) |
| Menu server | `npm run server` (env `PORT`, `HOME`, `XDG_CONFIG_HOME`, `ROMS_DIR`, `MEDIA_DIR`, `EMU_NO_DAEMON=1`, `EMU_NO_HOTKEY=1`, `EMU_NETD_BIN`, `EMU_NETD_TEST_LAN_DIR`, `EMU_NO_NETD=1`) |
| Sockets check | `ss -ltnup | grep -E 'emu-netd|node'` (TCP only on 127.0.0.1; UDP from emu-netd is the iroh endpoint) |
| Orphans | `pgrep -fa emu-netd` empty after the server stops |
| Secrets in logs | `grep -RInE '<generated value>' <captured logs>` in the tests themselves |
| Linux package | `node scripts/build.js linux --publish never` (P4; delete `dist/` after) |

## Do not touch

- Everything in the console-platform HANDOFF "Do not touch" list: `daemon/`, `ui/lib/hotkey.js`, `ui/lib/mappings.js`,
  `ui/lib/saves/*` (import `adapters.js` only), `ui/lib/inputconfig*.js`, `ui/lib/virtualpad.js`, `ui/lib/bluetooth.js`,
  `ui/lib/wiimote*.js`, the 127.0.0.1 binding and `allowed(req)`, game file names and game `title`/`console`,
  `plans/console-platform/reference/*`.
- `ui/lib/library.js`: unchanged in Round 3 (P4 step 3 changes only `server.js`/`index.html` around it; code removal is
  Round 5). `test/server-library.test.js` unmodified.
- Round 2 code except where a spec says: `ui/lib/video/*`, `ui/lib/media/*`, `ui/assets/player*.js`,
  `ui/lib/importer/*` (import layout helpers only), `ui/lib/procs.js`, `ui/lib/runner.js`, `ui/lib/emulatorinstall.js`.
- `.github/workflows/*` except the netd build step in P4 step 1; `.github/workflows/new-release.yml` not at all.
- `electron/main.js` except the `secretWrap` hook (P1 step 6).

## Step 0

- [x] `git log --oneline -3` and `git status` (clean apart from `plans/`); `npm ci && npm test` -> record counts
      (expected 488 pass, 0 fail); `cargo --version` (expected 1.97 in the container; iroh needs >= 1.91).
- [x] Commit this plan if not yet committed: `Plan: Round 3 (S5, S6, S7, S11 slice 3)` (includes the research appended
      to `plans/console-platform/research.md`).
- [x] Ask the owner README's 4 open questions in **one** message, recommended answer first. Do not wait: P1 needs none.
      Use the recommended answers if there is no reply by the step that needs them (Q1 by P2.5, Q2 by P3.3, Q4 never
      blocks); **owner answer 3, yes has no default: skip P4 step 4 without an explicit yes.** Note the answers here.
      Answered 2026-12-11: see README "Owner answers" (Q1 Tailscale first/relays off, Q2 yes, Q3 yes, Q4 version irrelevant).

## 0. Research ([R0-research.md](R0-research.md))

- [x] R-IROH, R-PAKE, R-QRLIB, R-SAFESTORAGE, R-RYUFW, R-RYULOG are in `plans/console-platform/research.md` (done by the
      planner 2026-12-11). Verify: six sections under "Round 3 research", each with sources and a recommendation.
      Re-checks listed in R0 are done by the steps that need them (P1.4, P1.5, P2.1, P4.1).

## 1. S5 identity and pairing ([P1-s5-identity-pairing.md](P1-s5-identity-pairing.md))

- [x] P1.2 **[opus]** root `Cargo.toml` (exclude `daemon`), `.gitignore`, `emu-core` identity/canon/b32/hlc/wire + tests.
      Verify: `cargo test -p emu-core`; daemon check command above; `git status` shows no `target/`.
      Built by Opus 2026-12-11 (steps 2-5 together, not committed); notes: [P1-build-notes-steps2-5.md](P1-build-notes-steps2-5.md).
- [x] P1.3 **[opus]** `emu-core::group` + proptests. Verify: `cargo test -p emu-core group`.
      Deviation: structural insert check; greedy self-consistent cutoff voids (spec P1 step 3 updated).
- [x] P1.4 **[opus]** `emu-core::pair` (QR, state machine, SAS, label, spake2 + confirmation, limits). Re-check the
      `spake2` 0.4 API. Verify: `cargo test -p emu-core pair`.
      spake2 0.4.0 API as expected (`start_a/start_b`, `finish`); code-mode k = HKDF(SPAKE2 key, transcript).
- [x] P1.5 **[opus]** `emu-netd` skeleton: handshake, control socket + token, iroh endpoint, `pair/1`, mDNS advert
      (`mdns-sd`), test LAN mode. Verify: `cargo test -p emu-netd`; manual handshake + wrong-token check; `ss` shows the
      control port on 127.0.0.1 only.
      `ss` missing in the container: use `/proc/net/tcp` (e2e test does). mdns-sd 0.22.1. New `authed` event after auth,
      `lockReason`, connect-time pair refusals = QUIC close code 1 (P1 spec updated). e2e: `cargo test -p emu-netd --test netd`.
- [x] P1.6a **[opus]** `ui/lib/netd/client.js`, `ui/lib/netd/supervisor.js` + tests; `electron/main.js` `secretWrap`.
      Verify: `node --test test/netd-client.test.js test/netd-supervisor.test.js`; read the main.js diff (async
      safeStorage only, `basic_text`/`unknown` -> null, nothing logged).
      Built by Opus 2026-12-11 with `test/devices-pair.test.js` (P1.6b [opus] part); `npm test` 516 pass (488 + 12 + 15
      + 1). main.js's existing `password-store=basic` switch forces `basic_text` on Linux, so no wrap key there yet
      (owner/P1.7 decision). Notes: [P1-6a-notes.md](P1-6a-notes.md).
- [x] P1.6b [sonnet] `scripts/build-netd.js`, `build:netd`, `devices.js`, `devices-routes.js`, server wiring (lazy start),
      `devicesui.js`, Devices tab, setup item, toast; tests; **[opus]** `test/devices-pair.test.js`.
      Verify: `npm test` green; `node --test test/devices-pair.test.js` passes with the binary built; manual
      `npm run server` with a temp config: Start My devices + QR visible.
- [x] P1.7 **[opus]** security review -> `research.md` "S5 security review"; fixes applied.
- [x] P1.8 [sonnet] S5 spec "As built"; commit `S5: device identity, group log, QR and code pairing`.
      Verify: `git show --stat HEAD` has no secrets/config/target files.

## 2. S6 device network ([P2-s6-device-network.md](P2-s6-device-network.md))

- [x] P2.1 **[opus]** iroh 1.7 API re-check + prototype (loopback and forced local relay); differences noted here.
      Done: `crates/emu-netd/tests/iroh_proto.rs`; 64 MiB direct and via local relay; notes in P2-build-notes-steps1-4.md.
- [x] P2.2 **[opus]** control additions (`paths.set`, `serve.set`, settings, `game.running`, peers).
- [x] P2.3 **[opus]** sync: group gossip, catalogs, addrs, state ops; `test/netd-catalog.test.js`, `test/netd-state.test.js`.
- [x] P2.4 **[opus]** transfer: `blob/1`, chunks, multi-source, resume, verify; `test/netd-transfer.test.js`,
      `test/netd-pause.test.js`. Verify: all four netd tests pass; `pgrep -fa emu-netd` empty afterwards.
- [x] P2.5 [sonnet] `downloads.js`, `netsync.js`, itemstate hook, routes, Downloads screen, badges, settings (relay
      default per owner Q1). Verify: `test/downloads.test.js`, `test/netsync.test.js`; `test/itemstate.test.js` unmodified + green.
- [x] P2.6 (done by the main session: mesh test rerun green, steps written below) **[opus]** relay-forced loopback rerun; owner away-from-home steps written into "Owner-only checks" below.
- [x] P2.7 [sonnet] device tiles in `/api/games` next to the old remote tiles; `test/server-library.test.js` unmodified + green.
- [x] P2.8 [sonnet] S6 spec "As built"; commit `S6: device mesh, catalog, transfers, state sync`.
      **S6 acceptance passed** (all P2 acceptance checks true): [x] - P4 step 3 needs this box.

## 3. S7 keys and firmware vault ([P3-s7-keys-vault.md](P3-s7-keys-vault.md))

- [x] P3.1 research done (R-RYUFW/R-RYULOG) - tick.
- [x] P3.2 [sonnet] `keys.js`, `validate.js` reason texts, `keys-routes.js`; `test/keys-format`, `keys-install`,
      `keys-log`. Verify: those tests; captured output has no generated hex.
- [x] P3.3 **[opus]** vault (`emu-core::vault`, netd `vault/1`, methods, events, ask-before-sending per owner Q2);
      Rust tests + `test/vault.test.js`; short vault security note appended to the S5 review in `research.md`.
- [x] P3.4 [sonnet] `keysui.js`, toasts, launch-error mapping. Verify: manual run with a generated fake `prod.keys` in a
      temp dir (delete it afterwards).
- [x] P3.5 [sonnet] S7 spec "As built"; commit `S7: keys and firmware import, private vault between my devices`.

## 4. S11 slice 3 ([P4-s11-slice3.md](P4-s11-slice3.md))

- [x] P4.1 [sonnet] package netd (`build.js`, `release-check.js` + test, setup item) + **[opus]** `release.yml` step;
      licence list. Verify: local Linux build has `resources/bin/emu-netd`; `dist/` deleted afterwards.
- [x] P4.2 [sonnet] Fix-it checks (7 new) + tests + UI blocks. Verify: `curl -s localhost:3000/api/fixit`.
- [x] P4.3 [sonnet] retire legacy share (**only if the "S6 acceptance passed" box above is ticked**).
- [x] P4.4 [sonnet] stop the config mirror (**only with the owner's explicit yes to README Q3**; own commit).
- [x] P4.5 [sonnet] README sections, S11 "Slice 3 as built"; commit `S11: package emu-netd, network and keys checks, retire legacy share`.

## 5. Browser drive ([P5-browser-drive.md](P5-browser-drive.md))

- [x] P5 [sonnet] two servers + fake LAN + headless Chromium + fake pad, checks 1-15; fix what breaks; record in S5/S6
      (and S7) "As built". Verify: no `pageerror`; nothing generated committed.

## Finish

- [ ] `npm test` and `cargo test --workspace` green; both HANDOFFs ticked; console-platform README research table and
      HANDOFF notes updated.
- [ ] Report to the owner: what was built, test counts, deviations, answers used, and the owner-only checks below.
      Ask before merging to `master` or pushing anywhere.

## Owner-only checks (cannot be done in the cloud container)

1. **Two real computers on the home LAN**: pair with the code (flow B); both show the same 6 digits; B on one cancels
   the other; a 6 GB game downloads over the LAN (Devices shows `direct`).
2. **Away from home (Tailscale first, owner answer 1)**: install Tailscale on both computers and sign in. On the home PC
   open My devices -> "Addresses of my other devices" on the laptop and type the PC's Tailscale address (`100.x.y.z`)
   (netd also lists its own Tailscale address by itself, so this may be automatic: note whether the laptop found it).
   Put the laptop on a phone hotspot: the PC shows "online" with path `direct`; a 6 GB download starts and runs at full
   speed; note path and speed. If Tailscale only relays (slow), note that too. With relays `off` and no Tailscale the
   device must say "offline", not hang. Later: switch "Relay servers" to n0 public relays (one tap, no re-pairing)
   and repeat; note whether big downloads are acceptable.
3. **Laptop sleep**: the other device shows "offline" within about 5 s; the download resumes after wake.
4. **Electron keyring**: on a desktop with GNOME Keyring/KWallet, Fix-it says keys are protected; on Windows too (DPAPI);
   `device.json` shows `wrapped: true`.
5. **Real Ryujinx**: import your own `prod.keys` from a folder; a Switch game starts; install firmware from your own dump
   via the menu; Ryujinx shows that firmware version; a game needing newer keys shows the "needs newer keys" message.
6. **Keys to a second device**: "Get from my devices" on the laptop; both show the notification; the laptop runs a game.
7. **Remove a device** (pretend lost): it can no longer list or download anything; its approvals after the cutoff vanish.
8. **Phone QR** (Round 4, S9): scanning the TV's QR - not testable until the phone app exists.

## Notes from sessions

(append dated lines here)
