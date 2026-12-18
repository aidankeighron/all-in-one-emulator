# Review fixes: group protocol (items 4, 5, 6, 7-last, Rust missing tests)

Branch `fix/group-protocol`. Aidan's words: "go and fix all of the issues that you found. for the emulator repo"

## What changed

**Rules** (full text in the module doc of `crates/emu-core/src/group.rs`):

- Backdated ops are ignored: an op whose HLC is not later than every HLC in its causal past never takes effect. The
  local API observes the log's max HLC before signing, so honest ops always pass.
- A `remove` of T by another device voids every op by T that is not in the remove's causal past (adds, removes,
  renames, any branch), plus, with `cutoffHlc`, T's ops at/after the cutoff even if the remover saw them (so a thief's
  seen removes and renames are undone too, not only adds). T stays removed for good ("banned").
- A remove whose target is its signer is a *leave*: it voids the leaver's unseen ops, and the device is a member again
  once an effective `add` has the leave in its causal past (pairing again works; `add` now refuses only banned devices).
- Removes are applied one at a time in a fixed order: senior signer first (depth in the add tree, then time of its
  first add; both set by the adder, so a thief cannot fake them), then (hlc, hash). A remove applies only if still
  effective under the voids applied before it, so two devices removing each other leaves exactly one; the group never
  empties through removes. If a later remove makes an earlier applied one ineffective, the evaluation restarts without
  it (at most 64 times). A remove whose cutoff would void its own signer still removes its target (no cutoff voids).
- Member record = latest effective add by (hlc, hash), so the same device added by two members at once converges;
  device renames older than that add do not apply. Over 32 members after concurrent adds: the most senior 32 are kept.

**Size limits** (received ops only; a log loaded from disk is not re-checked): per signer 64 KB of create/add/rename
and 32 KB of removes; all signers 1 MB of create/add/rename plus a separate 512 KB reserve for removes. One member
spamming renames gets only its share; adding, renaming and removing it keep working.

**Cost / lock**: the old greedy (try every cutoff remove, full recompute each try, every round) is replaced by one pass
in priority order; a full effectiveness pass (O(ops x adds per signer)) runs only when a remove voids something new.
`App::merge_group_ops` merges on a clone without the main lock and swaps it in if the group did not change meanwhile
(else merges again under the lock).

**Leave (item 4)**: `group.leave` signs the leave, stores it with its causal past and the members still to tell in
`<configDir>/identity/parting.json` (new `crates/emu-netd/src/farewell.rs`), then forgets the group as before.
Members still see the leaver as a member and keep dialling it on sync/1; `net.rs` answers such a member (after its
hello for that group) with only the `ops` frames of the leave, then 403, like `serve_removed`. The member merges them
and drops the device. The file is removed when every member was told, or when the device joins that group again.
The two frames are written in the same JSON shape as `mesh::SyncFrame` (mesh.rs was not touched).

**Lost device (item 5)**: `ui/assets/devicesui.js` `lostFlow` (lines ~316-327) now sends one
`POST /api/devices/remove {deviceId, cutoffHlc}` (cutoff = "last had it" time, `0` for "Earlier") instead of one
remove per device it added; the toast text is unchanged. No route change was needed (`devices-routes.js` already
passed `cutoffHlc`).

## Files

- `crates/emu-core/src/group.rs`: rules, limits, `leave()`, `is_banned()`, `Group: Clone`, tests.
- `crates/emu-netd/src/farewell.rs` (new), `app.rs` (leave, parting state, merge outside the lock, clear parting on
  re-join), `net.rs` (serve the leave to members of a left group), `main.rs` (`mod farewell`).
- `crates/emu-netd/tests/netd.rs`: e2e leave test.
- `ui/assets/devicesui.js` (lostFlow only), `test/lost-device.test.js` (new).

## Tests

emu-core `group::tests`: `leave_is_seen_by_others_and_device_can_pair_again`, `concurrent_leave_and_ops_of_the_leaver`,
`removed_device_cannot_act_before_it_hears_of_removal`, `mutual_removal_keeps_exactly_one`,
`cutoff_undoes_seen_removes_and_renames_of_a_stolen_device`, `lost_device_with_unknown_time_voids_all_it_did`,
`backdated_op_is_ignored`, `same_device_added_twice_at_once_converges`, `member_limit_with_concurrent_adds`,
`log_cap_cannot_be_used_up_by_one_member_and_removal_stays_possible` (2,500 renames from one device; then 1 MB filled
by many devices: adds refused, removes still fit), `many_ops_and_removes_evaluate_quickly`; property tests now also do
leaves and re-adds and check that removes alone never empty the group (also run once with 3,000 cases, release).
emu-netd: `farewell::tests` (frame shape, file), e2e `leaving_is_seen_by_the_others_and_the_device_can_pair_again`
(leave seen by the other netd, pair again works, leave while the other is off is delivered after both restart).
Node: `test/lost-device.test.js`.

Results (Linux): `cargo test --workspace` 108 passed (was 94); `cargo clippy --workspace --all-targets` clean;
`npm test` 580 passed.

## Limits and things to know

- Not run on Windows. Nothing here is path-specific; `parting.json` is written with the same private-file helper as
  `group.json`.
- A leave reaches members only when they dial the leaver (i.e. while it is online, including after a restart). A
  device that leaves and is never online again stays listed on the others until removed by hand.
- Only one pending leave is kept: leaving a second group before the first one's members were told forgets the first.
- Size limits are checked against what a device holds when an op arrives (as the old 1 MB cap was). A member that
  goes over its share while sending different ops to different devices can make them disagree about which of its
  extra ops they hold, and ops built on those can then wait as pending on the others. Removing that member stays
  possible. Fully fixing this needs equivocation handling (a member signing two branches), which is a bigger change.
- Seniority decides real mutual-removal races. A thief holding a more senior device (e.g. the founder) wins a race
  against a more junior device's remove made at the same time; with the remover's cutoff and the "unseen ops are void"
  rule it cannot win against a remove it has not raced.
- "Earlier" in Lost device now voids everything the lost device ever did (cutoff 0), including removes it made long
  ago: a device it once removed counts as a member again on the others (shown offline) and may need removing again.
  The old UI removed every device it had added, which `cutoff 0` also does.
- Behaviour change for honest races: a remove now also cancels what the removed device did that the remover had not
  seen (e.g. a device it added at the same moment). That is the intended security trade-off.
