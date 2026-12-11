# R0 Research for Round 3 (R-IROH, R-PAKE, R-QRLIB, R-SAFESTORAGE, R-RYUFW, R-RYULOG)

Status: **done by the planner on 2026-12-11**; results are in
[`plans/console-platform/research.md`](../console-platform/research.md) under "Round 3 research". This file says what
was checked, what was not, and what each builder must re-check before relying on it. Builder: [opus] for any re-check.

## What was checked live

| Item | Checked against | Result in one line |
|---|---|---|
| R-IROH | iroh blog/docs, crates.io API | iroh 1.7.0 (1.0 on 2026-06-15); public relays hobby-only, rate-limited, latest-version-only; iroh-blobs 0.105 (pre-1.0); LAN lookup = `iroh-mdns-address-lookup` 0.6.1 |
| R-PAKE | RustCrypto/PAKEs README (via fetch), crates.io | `spake2` 0.4.0, unaudited (repo says so); CPace crates young; choose spake2 + key confirmation |
| R-QRLIB | crates.io, Google ML Kit docs | `qrcode` 0.15 renders SVG in netd; Android: Google code scanner (no camera permission) |
| R-SAFESTORAGE | electronjs.org safe-storage docs | sync API deprecated (removed in Electron 46); use async; `basic_text` = unprotected |
| R-RYUFW | Ryubing source (git.ryujinx.app, Canary-1.4.6 + tag 1.4.0) | `--install-firmware <zip/xci/dir>` opens GUI + Yes/No; installer layout `temp/<ncaId>.nca/00` -> `registered` |
| R-RYULOG | same source | `Your key set is missing a key with the name: <n>`, `Using Firmware Version: <v>`, header-key line, UserError 1-4 |

## Not verified (re-check where marked)

1. **iroh 1.7 API names** (endpoint builder without DNS/pkarr, adding known addresses, relay mode, connection path
   type direct/relay, test relay helper). Re-check on docs.rs **at P2 step 1** [opus].
2. **`iroh-mdns-address-lookup` 0.6 API** and whether it works across Windows/Linux firewalls. P2 step 1 [opus].
3. **`spake2` 0.4 API** (`Spake2::<Ed25519Group>::start_a/start_b`, `finish`). P1 step 4 [opus].
4. **`mdns-sd` crate** for the `_emumenu-pair._udp` advert (version not looked up). P1 step 5 [opus].
5. **LibHac exception texts** behind the Ryujinx log lines (GitHub blocked). Owner check with a real key file.
6. **BuiltInSystem content path** = `<data root>/bis/system/Contents` (memory; consistent with the existing S7 note).
   Owner check with a real Ryujinx.
7. Licences of `qrcode`, `spake2`, `mdns-sd`, iroh crates (all believed MIT/Apache-2.0; confirm with
   `cargo metadata --format-version 1 | ...` or `cargo deny` if installed, P4 step 1).

## Done when

- `research.md` has the six sections with sources and "what the code must do" (yes, as of this plan).
- Each re-check above is ticked in [HANDOFF.md](HANDOFF.md) by the step that needs it, with one line if anything differed.
