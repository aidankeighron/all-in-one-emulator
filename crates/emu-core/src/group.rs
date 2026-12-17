//! "My devices": a hash-linked log of signed membership operations (`create`, `add`, `remove`, `rename`).
//!
//! Validation (per op, independent of local state so every device accepts the same ops): `v == 1`, right `groupId`,
//! fields match the op kind, canonical size <= 4 KB, HLC well-formed and signed by `by`, not more than 24 h ahead,
//! Ed25519 signature over the canonical op without `sig`, every `prev` known (else the op waits in `pending`, at most
//! 256), exactly one `create`, and the signer has a `create`/`add` in the op's causal past ("unknown signer" otherwise).
//! Size limits for received ops (a safety valve, not part of the membership rules): each signer may put at most
//! `MAX_SIGNER_BYTES` of create/add/rename ops and `MAX_SIGNER_REMOVE_BYTES` of removes into the log; all signers
//! together `MAX_LOG_BYTES` of create/add/rename ops plus a separate `MAX_REMOVE_BYTES` reserve for removes, so one
//! misbehaving member can never fill the log and removing it always stays possible.
//!
//! Membership (derived; the log is the truth; the same set of ops gives the same result on every device):
//! - An op is *ignored* if its HLC is not later than every HLC in its causal past (backdated).
//! - An op is *effective* when it is not voided or ignored and its signer has an effective `create`/`add` in the op's
//!   causal past. The `create` is always effective.
//! - A `remove` R of T by another device (once applied, below) voids every op signed by T that is not in R's causal
//!   past (whatever T did that the remover had not seen: adds, removes, renames, on any branch), and with `cutoffHlc`
//!   also T's ops at or after the cutoff that the remover had seen. Anything that only voided ops made valid stops
//!   being effective too. T is removed for good (it must pair again with new keys).
//! - A `remove` whose target is its signer is *leaving*: it voids the leaver's ops that are not in its causal past and
//!   that no later `add` of the leaver vouches for. A device that left is a member again once an effective `add` of it
//!   has the leave in its causal past (it paired again).
//! - Removes are applied one by one in a fixed order: senior signers first (depth in the add tree, then the time of
//!   the signer's first add), then (hlc, hash). A remove is applied only if it is still effective under the voids of
//!   those applied before it, so when two devices remove each other at the same time exactly one remove takes effect
//!   and the group never empties. An applied remove whose cutoff would void its own signer removes its target but
//!   voids nothing by cutoff. If a later remove's voids make an earlier applied one ineffective, the computation
//!   starts again without that one (deterministic, at most `MAX_ROUNDS` times).
//! - A device is a member when it has an effective `create`/`add`, no applied remove by another device targets it, and
//!   every applied leave of it is followed by an effective `add` of it. At most `MAX_MEMBERS`: if concurrent adds go
//!   over, the most senior are kept. Its record comes from its latest effective add (by hlc, hash), so two members
//!   adding the same device at the same moment end with the same record everywhere.
//! - Renames (device name or group name) are last-writer-wins by (hlc, hash) among effective renames; a device rename
//!   older than the device's chosen add does not apply.

use crate::hlc::{check_skew, Clock, Hlc};
use crate::identity::{self, Identity};
use crate::{b32, b64u_decode, b64u_encode, canon, sha256, Error, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};

pub const MAX_MEMBERS: usize = 32;
/// Distinct devices that may ever be added to one log (members + removed).
pub const MAX_DEVICES_EVER: usize = 64;
/// All create/add/rename ops together.
pub const MAX_LOG_BYTES: usize = 1 << 20;
/// Create/add/rename ops of one signer (an honest device uses a few KB).
pub const MAX_SIGNER_BYTES: usize = 64 << 10;
/// All removes together (a reserve the other ops cannot use up).
pub const MAX_REMOVE_BYTES: usize = 512 << 10;
/// Removes of one signer.
pub const MAX_SIGNER_REMOVE_BYTES: usize = 32 << 10;
/// Restarts of the remove ordering (see the module doc) before the last result is used as it is.
const MAX_ROUNDS: usize = 64;
pub const MAX_OP_BYTES: usize = 4096;
pub const MAX_PENDING: usize = 256;
pub const MAX_PREV: usize = 64;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceRecord {
    pub device_id: String,
    pub box_pub: String,
    pub name: String,
    pub platform: String,
    pub kind: String,
    pub created_at: u64,
}

impl DeviceRecord {
    pub fn validate(&self) -> Result<()> {
        if !identity::is_device_id(&self.device_id) {
            return Err(Error::Invalid("bad deviceId".into()));
        }
        if b32::decode_fixed::<32>(&self.box_pub).is_err() {
            return Err(Error::Invalid("bad boxPub".into()));
        }
        if !identity::valid_name(&self.name) {
            return Err(Error::Invalid("bad device name".into()));
        }
        if !identity::PLATFORMS.contains(&self.platform.as_str()) || !identity::KINDS.contains(&self.kind.as_str()) {
            return Err(Error::Invalid("bad platform or kind".into()));
        }
        if self.created_at > canon::MAX_INT {
            return Err(Error::Invalid("bad createdAt".into()));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OpKind {
    Create,
    Add,
    Remove,
    Rename,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupOp {
    pub v: u32,
    pub group_id: String,
    pub op: OpKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<DeviceRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cutoff_hlc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_name: Option<String>,
    pub by: String,
    pub hlc: String,
    pub prev: Vec<String>,
    pub sig: String,
}

/// What an op says, before it is signed.
#[derive(Clone, Debug)]
pub enum OpBody {
    Create { device: DeviceRecord, group_name: String },
    Add { device: DeviceRecord },
    Remove { target: String, cutoff_hlc: Option<String> },
    RenameDevice { device: DeviceRecord },
    RenameGroup { group_name: String },
}

impl GroupOp {
    /// Canonical bytes of the op without `sig` (what is signed).
    pub fn signing_bytes(&self) -> Result<Vec<u8>> {
        let mut v = serde_json::to_value(self).map_err(|e| Error::Canon(e.to_string()))?;
        v.as_object_mut().expect("op is an object").remove("sig");
        canon::to_vec(&v)
    }

    /// Canonical bytes of the whole op.
    pub fn canonical(&self) -> Result<Vec<u8>> {
        canon::to_vec_of(self)
    }

    /// Op id: base32 sha256 of the canonical op (with `sig`).
    pub fn hash(&self) -> Result<String> {
        Ok(b32::encode(&sha256(&self.canonical()?)))
    }

    /// Build and sign an op (no group rules checked; see `Group` methods for that).
    pub fn sign(id: &Identity, group_id: &str, hlc: &Hlc, prev: Vec<String>, body: OpBody) -> Result<GroupOp> {
        let mut op = GroupOp {
            v: 1,
            group_id: group_id.to_string(),
            op: OpKind::Create,
            device: None,
            target: None,
            cutoff_hlc: None,
            group_name: None,
            by: id.device_id(),
            hlc: hlc.to_string(),
            prev,
            sig: String::new(),
        };
        match body {
            OpBody::Create { device, group_name } => {
                op.device = Some(device);
                op.group_name = Some(group_name);
            }
            OpBody::Add { device } => {
                op.op = OpKind::Add;
                op.device = Some(device);
            }
            OpBody::Remove { target, cutoff_hlc } => {
                op.op = OpKind::Remove;
                op.target = Some(target);
                op.cutoff_hlc = cutoff_hlc;
            }
            OpBody::RenameDevice { device } => {
                op.op = OpKind::Rename;
                op.device = Some(device);
            }
            OpBody::RenameGroup { group_name } => {
                op.op = OpKind::Rename;
                op.group_name = Some(group_name);
            }
        }
        op.sig = b64u_encode(&id.sign(&op.signing_bytes()?));
        Ok(op)
    }

    /// Stateless checks (everything except `prev` existence and signer history). Returns the canonical size.
    pub fn check(&self, group_id: &str, now_ms: Option<u64>) -> Result<usize> {
        let inv = |m: &str| Err(Error::Invalid(m.to_string()));
        if self.v != 1 {
            return inv("unknown op version");
        }
        if self.group_id != group_id {
            return Err(Error::Group("wrong groupId".into()));
        }
        let size = self.canonical()?.len();
        if size > MAX_OP_BYTES {
            return Err(Error::Limit("op larger than 4 KB".into()));
        }
        if !identity::is_device_id(&self.by) {
            return inv("bad signer id");
        }
        let hlc = Hlc::parse(&self.hlc)?;
        if hlc.device != self.by {
            return inv("hlc device is not the signer");
        }
        if let Some(now) = now_ms {
            check_skew(&hlc, now)?;
        }
        if self.prev.len() > MAX_PREV {
            return Err(Error::Limit("too many prev".into()));
        }
        let mut seen = BTreeSet::new();
        for p in &self.prev {
            if b32::decode_fixed::<32>(p).is_err() || !seen.insert(p) {
                return inv("bad prev");
            }
        }
        if self.device.is_some() && self.device.as_ref().unwrap().validate().is_err() {
            return inv("bad device record");
        }
        if let Some(n) = &self.group_name {
            if !identity::valid_name(n) {
                return inv("bad group name");
            }
        }
        let (d, t, c, g) = (self.device.is_some(), self.target.is_some(), self.cutoff_hlc.is_some(), self.group_name.is_some());
        let shape_ok = match self.op {
            OpKind::Create => {
                d && g && !t && !c && self.prev.is_empty() && self.device.as_ref().unwrap().device_id == self.by
            }
            OpKind::Add => d && !g && !t && !c && !self.prev.is_empty() && self.device.as_ref().unwrap().device_id != self.by,
            OpKind::Remove => !d && !g && t && !self.prev.is_empty(),
            OpKind::Rename => (d ^ g) && !t && !c && !self.prev.is_empty(),
        };
        if !shape_ok {
            return inv("fields do not match op kind");
        }
        if let Some(target) = &self.target {
            if !identity::is_device_id(target) {
                return inv("bad remove target");
            }
        }
        if let Some(cut) = &self.cutoff_hlc {
            Hlc::parse(cut)?;
        }
        let sig = b64u_decode(&self.sig).map_err(|_| Error::BadSignature)?;
        identity::verify(&self.by, &self.signing_bytes()?, &sig)?;
        Ok(size)
    }
}

/// Persisted cache, `<configDir>/identity/group.json`. On load only `ops` are trusted (re-validated).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupState {
    pub schema_version: u32,
    pub group_id: String,
    pub group_name: String,
    pub ops: Vec<GroupOp>,
    pub heads: Vec<String>,
    pub members: Vec<DeviceRecord>,
    pub removed: Vec<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AddedBy {
    pub device_id: String,
    pub name: String,
    /// HLC wall part of the add (ms).
    pub at: u64,
    pub hlc: String,
}

#[derive(Clone, Default)]
struct BitSet(Vec<u64>);
impl BitSet {
    fn with_len(n: usize) -> Self {
        BitSet(vec![0; n.div_ceil(64)])
    }
    fn set(&mut self, i: usize) {
        if i / 64 >= self.0.len() {
            self.0.resize(i / 64 + 1, 0);
        }
        self.0[i / 64] |= 1 << (i % 64);
    }
    fn get(&self, i: usize) -> bool {
        self.0.get(i / 64).is_some_and(|w| w & (1 << (i % 64)) != 0)
    }
    fn union(&mut self, o: &BitSet) {
        if o.0.len() > self.0.len() {
            self.0.resize(o.0.len(), 0);
        }
        for (a, b) in self.0.iter_mut().zip(&o.0) {
            *a |= b;
        }
    }
}

/// Derived view of the log.
#[derive(Clone, Debug, Default)]
struct View {
    members: BTreeMap<String, DeviceRecord>,
    /// Not members because of an applied remove (by others, or a leave not followed by a new add).
    removed: BTreeSet<String>,
    /// Removed by another device: never a member again with these keys.
    banned: BTreeSet<String>,
    group_name: String,
    heads: Vec<String>,
    #[cfg_attr(not(test), allow(dead_code))]
    effective: Vec<bool>,
    /// Applied removes that are effective (what removes a device).
    applied: Vec<bool>,
}

#[derive(Clone)]
pub struct Group {
    group_id: String,
    ops: Vec<GroupOp>,     // accepted, topological order
    hashes: Vec<String>,   // hash of ops[i]
    hlcs: Vec<Hlc>,        // parsed hlc of ops[i]
    index: HashMap<String, usize>,
    anc: Vec<BitSet>,      // strict ancestors of ops[i]
    /// Index of the op with the largest HLC among ops[i] and its ancestors.
    top: Vec<usize>,
    /// ops[i] is backdated: its HLC is not later than every HLC in its causal past.
    backdated: Vec<bool>,
    pending: HashMap<String, GroupOp>,
    /// Bytes of create/add/rename ops, and of removes; per signer: (other, removes).
    bytes: usize,
    remove_bytes: usize,
    signer_bytes: HashMap<String, (usize, usize)>,
    view: View,
}

impl std::fmt::Debug for Group {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Group")
            .field("groupId", &self.group_id)
            .field("ops", &self.ops.len())
            .field("members", &self.view.members.keys().collect::<Vec<_>>())
            .field("removed", &self.view.removed)
            .finish()
    }
}

impl Group {
    fn empty(group_id: &str) -> Group {
        Group {
            group_id: group_id.to_string(),
            ops: vec![],
            hashes: vec![],
            hlcs: vec![],
            index: HashMap::new(),
            anc: vec![],
            top: vec![],
            backdated: vec![],
            pending: HashMap::new(),
            bytes: 0,
            remove_bytes: 0,
            signer_bytes: HashMap::new(),
            view: View::default(),
        }
    }

    /// Start a new group: random 128-bit id and a `create` op signed by `id` for `me`.
    pub fn create(id: &Identity, me: DeviceRecord, group_name: &str, clock: &mut Clock, wall_ms: u64) -> Result<Group> {
        if me.device_id != id.device_id() {
            return Err(Error::Group("record is not this device".into()));
        }
        let group_id = b32::encode(&crate::random_array::<16>());
        let mut g = Group::empty(&group_id);
        let op = GroupOp::sign(id, &group_id, &clock.now(wall_ms), vec![], OpBody::Create { device: me, group_name: group_name.to_string() })?;
        g.insert(op, Some(wall_ms))?;
        Ok(g)
    }

    /// Rebuild from a list of ops (any order). Every op must be valid and none may stay pending. `now_ms` = None skips
    /// the clock-skew check (local, already-accepted data).
    pub fn from_ops(group_id: &str, ops: &[GroupOp], now_ms: Option<u64>) -> Result<Group> {
        if b32::decode_fixed::<16>(group_id).is_err() {
            return Err(Error::Invalid("bad groupId".into()));
        }
        let mut g = Group::empty(group_id);
        for op in ops {
            g.insert_raw(op.clone(), now_ms)?;
        }
        g.recompute();
        if !g.pending.is_empty() {
            return Err(Error::Group("ops reference unknown prev".into()));
        }
        if g.ops.is_empty() {
            return Err(Error::Group("no create op".into()));
        }
        Ok(g)
    }

    pub fn from_state(state: &GroupState) -> Result<Group> {
        Group::from_ops(&state.group_id, &state.ops, None)
    }

    pub fn to_state(&self) -> GroupState {
        GroupState {
            schema_version: 1,
            group_id: self.group_id.clone(),
            group_name: self.view.group_name.clone(),
            ops: self.ops.clone(),
            heads: self.view.heads.clone(),
            members: self.members(),
            removed: self.removed(),
        }
    }

    /// Insert one op. `Ok(true)` = accepted (and any pending ops it unblocked), `Ok(false)` = duplicate or now pending.
    pub fn insert(&mut self, op: GroupOp, now_ms: Option<u64>) -> Result<bool> {
        let r = self.insert_raw(op, now_ms);
        if matches!(r, Ok(true)) {
            self.recompute();
        }
        r
    }

    /// Insert without recomputing the derived view (callers recompute once after a batch).
    fn insert_raw(&mut self, op: GroupOp, now_ms: Option<u64>) -> Result<bool> {
        let h = op.hash()?;
        if self.index.contains_key(&h) || self.pending.contains_key(&h) {
            return Ok(false);
        }
        let size = op.check(&self.group_id, now_ms)?;
        if op.prev.iter().any(|p| !self.index.contains_key(p)) {
            if op.op == OpKind::Create {
                return Err(Error::Group("create must have no prev".into()));
            }
            if self.pending.len() >= MAX_PENDING {
                return Err(Error::Limit("too many pending ops".into()));
            }
            self.pending.insert(h, op);
            return Ok(false);
        }
        let enforce = now_ms.is_some();
        self.accept(op, h, size, enforce)?;
        // Unblock pending ops.
        loop {
            let ready: Vec<String> = self
                .pending
                .iter()
                .filter(|(_, o)| o.prev.iter().all(|p| self.index.contains_key(p)))
                .map(|(h, _)| h.clone())
                .collect();
            if ready.is_empty() {
                break;
            }
            for h in ready {
                let o = self.pending.remove(&h).unwrap();
                let size = o.canonical()?.len();
                // A pending op that turns out invalid is dropped, not fatal for the op that unblocked it.
                let _ = self.accept(o, h, size, enforce);
            }
        }
        Ok(true)
    }

    /// Insert many ops, skipping invalid ones. Returns how many were accepted and how many were refused.
    pub fn merge(&mut self, ops: &[GroupOp], now_ms: Option<u64>) -> (usize, usize) {
        let before = self.ops.len();
        let mut refused = 0;
        for op in ops {
            if self.insert_raw(op.clone(), now_ms).is_err() {
                refused += 1;
            }
        }
        if self.ops.len() != before {
            self.recompute();
        }
        (self.ops.len() - before, refused)
    }

    /// `enforce`: apply the size limits (received ops; a log loaded from disk was checked when it was received).
    fn accept(&mut self, op: GroupOp, h: String, size: usize, enforce: bool) -> Result<()> {
        let is_remove = op.op == OpKind::Remove;
        let (mine, mine_rm) = self.signer_bytes.get(&op.by).copied().unwrap_or((0, 0));
        if enforce {
            if is_remove {
                if self.remove_bytes + size > MAX_REMOVE_BYTES {
                    return Err(Error::Limit("too many remove ops in the log".into()));
                }
                if mine_rm + size > MAX_SIGNER_REMOVE_BYTES {
                    return Err(Error::Limit("this device signed too many removes".into()));
                }
            } else {
                if self.bytes + size > MAX_LOG_BYTES {
                    return Err(Error::Limit("op log larger than 1 MB".into()));
                }
                if mine + size > MAX_SIGNER_BYTES {
                    return Err(Error::Limit("this device used up its share of the op log".into()));
                }
            }
        }
        let mut anc = BitSet::with_len(self.ops.len() + 1);
        for p in &op.prev {
            let i = self.index[p];
            anc.set(i);
            anc.union(&self.anc[i]);
        }
        match op.op {
            OpKind::Create => {
                if !self.ops.is_empty() {
                    return Err(Error::Group("second create".into()));
                }
            }
            _ => {
                if self.ops.is_empty() {
                    return Err(Error::Group("no create yet".into()));
                }
                // Structural signer check: `by` has a create/add somewhere in the causal past.
                let known = (0..self.ops.len()).any(|i| anc.get(i) && added_device(&self.ops[i]) == Some(op.by.as_str()));
                if !known {
                    return Err(Error::Group("unknown signer".into()));
                }
                if op.op == OpKind::Add {
                    let new_id = &op.device.as_ref().unwrap().device_id;
                    let ever: BTreeSet<&str> = self.ops.iter().filter_map(added_device).collect();
                    if !ever.contains(new_id.as_str()) && ever.len() >= MAX_DEVICES_EVER {
                        return Err(Error::Limit("too many devices".into()));
                    }
                }
            }
        }
        let hlc = Hlc::parse(&op.hlc)?;
        // Latest HLC in the causal past (the parents' `top` cover their own pasts).
        let top_past = op.prev.iter().map(|p| self.top[self.index[p]]).max_by(|&a, &b| self.hlcs[a].cmp(&self.hlcs[b]));
        let backdated = top_past.is_some_and(|t| hlc <= self.hlcs[t]);
        let i = self.ops.len();
        self.top.push(match top_past {
            Some(t) if backdated => t,
            _ => i,
        });
        self.backdated.push(backdated);
        self.index.insert(h.clone(), i);
        self.hashes.push(h);
        self.hlcs.push(hlc);
        self.anc.push(anc);
        let e = self.signer_bytes.entry(op.by.clone()).or_default();
        if is_remove {
            e.1 = mine_rm + size;
            self.remove_bytes += size;
        } else {
            e.0 = mine + size;
            self.bytes += size;
        }
        self.ops.push(op);
        Ok(())
    }

    /// Effective flags for a given void set (see the module doc). One pass in log (topological) order.
    fn effective(&self, voided: &[bool], adds: &HashMap<&str, Vec<usize>>) -> Vec<bool> {
        let n = self.ops.len();
        let mut eff = vec![false; n];
        for i in 0..n {
            let op = &self.ops[i];
            if op.op == OpKind::Create {
                eff[i] = true;
                continue;
            }
            if voided[i] || self.backdated[i] {
                continue;
            }
            let anc = &self.anc[i];
            eff[i] = adds.get(op.by.as_str()).is_some_and(|v| v.iter().any(|&j| anc.get(j) && eff[j]));
        }
        eff
    }

    /// Ops that remove `r` voids (see the module doc). `with_cutoff` = false ignores its cutoff.
    fn voids_of(&self, r: usize, eff: &[bool], with_cutoff: bool, by_signer: &HashMap<&str, Vec<usize>>, adds: &HashMap<&str, Vec<usize>>) -> Vec<usize> {
        let op = &self.ops[r];
        let target = op.target.as_deref().unwrap();
        let ranc = &self.anc[r];
        let mut out = vec![];
        let Some(theirs) = by_signer.get(target) else { return out };
        if op.by == target {
            // Leaving: void what the leaver did that the leave does not cover, unless a later add of it vouches for it.
            let readds: Vec<usize> = adds.get(target).map(|v| v.iter().copied().filter(|&a| eff[a] && self.anc[a].get(r)).collect()).unwrap_or_default();
            for &x in theirs {
                if x != r && !ranc.get(x) && !readds.iter().any(|&a| self.anc[x].get(a)) {
                    out.push(x);
                }
            }
        } else {
            let cut = if with_cutoff { op.cutoff_hlc.as_deref().and_then(|c| Hlc::parse(c).ok()) } else { None };
            for &x in theirs {
                if self.ops[x].op != OpKind::Create && (!ranc.get(x) || cut.as_ref().is_some_and(|c| self.hlcs[x] >= *c)) {
                    out.push(x);
                }
            }
        }
        out
    }

    /// Seniority of each device: (depth in the add tree, hlc, hash) of its earliest non-backdated create/add. Devices
    /// whose adder has no seniority yet sort last.
    fn seniority(&self) -> HashMap<&str, (u32, &Hlc, &str)> {
        let mut first: BTreeMap<(&Hlc, &str), usize> = BTreeMap::new();
        let mut seen: HashMap<&str, (&Hlc, &str)> = HashMap::new();
        for (i, op) in self.ops.iter().enumerate() {
            let Some(d) = added_device(op) else { continue };
            if self.backdated[i] {
                continue;
            }
            let key = (&self.hlcs[i], self.hashes[i].as_str());
            if seen.get(d).is_none_or(|k| key < *k) {
                if let Some(old) = seen.insert(d, key) {
                    first.remove(&old);
                }
                first.insert(key, i);
            }
        }
        let mut out: HashMap<&str, (u32, &Hlc, &str)> = HashMap::new();
        for (key, i) in first {
            let op = &self.ops[i];
            let depth = if op.op == OpKind::Create { 0 } else { out.get(op.by.as_str()).map(|s| s.0.saturating_add(1)).unwrap_or(u32::MAX) };
            out.insert(added_device(op).unwrap(), (depth, key.0, key.1));
        }
        out
    }

    /// Apply removes in priority order (see the module doc). Returns (effective, applied-and-effective).
    fn evaluate(&self) -> (Vec<bool>, Vec<bool>) {
        let n = self.ops.len();
        let mut adds: HashMap<&str, Vec<usize>> = HashMap::new();
        let mut by_signer: HashMap<&str, Vec<usize>> = HashMap::new();
        for (i, op) in self.ops.iter().enumerate() {
            if let Some(d) = added_device(op) {
                adds.entry(d).or_default().push(i);
            }
            by_signer.entry(op.by.as_str()).or_default().push(i);
        }
        let sen = self.seniority();
        let last = (u32::MAX, None, "");
        let mut order: Vec<usize> = (0..n).filter(|&i| self.ops[i].op == OpKind::Remove && !self.backdated[i]).collect();
        order.sort_by_cached_key(|&i| {
            let s = sen.get(self.ops[i].by.as_str()).map(|s| (s.0, Some(s.1), s.2)).unwrap_or(last);
            (s, &self.hlcs[i], self.hashes[i].as_str())
        });
        let mut excluded = vec![false; n];
        let mut round = 0;
        loop {
            round += 1;
            let mut voided = vec![false; n];
            let mut eff = self.effective(&voided, &adds);
            let mut applied: Vec<usize> = vec![];
            for &r in &order {
                if excluded[r] || !eff[r] {
                    continue;
                }
                // With its cutoff, then (if that would void its own signer) without, then (same) voiding nothing.
                for with_cutoff in [true, false] {
                    let new: Vec<usize> = self.voids_of(r, &eff, with_cutoff, &by_signer, &adds).into_iter().filter(|&x| !voided[x]).collect();
                    if new.is_empty() {
                        break;
                    }
                    for &x in &new {
                        voided[x] = true;
                    }
                    let e = self.effective(&voided, &adds);
                    if e[r] {
                        eff = e;
                        break;
                    }
                    for &x in &new {
                        voided[x] = false;
                    }
                }
                applied.push(r);
            }
            let broken: Vec<usize> = applied.iter().copied().filter(|&r| !eff[r]).collect();
            if broken.is_empty() || round >= MAX_ROUNDS {
                let mut out = vec![false; n];
                for r in applied {
                    out[r] = eff[r];
                }
                return (eff, out);
            }
            for r in broken {
                excluded[r] = true;
            }
        }
    }

    fn recompute(&mut self) {
        let (eff, applied) = self.evaluate();
        let mut banned = BTreeSet::new();
        let mut leaves: HashMap<&str, Vec<usize>> = HashMap::new();
        for (i, op) in self.ops.iter().enumerate() {
            if applied[i] {
                let t = op.target.as_deref().unwrap();
                if t == op.by {
                    leaves.entry(t).or_default().push(i);
                } else {
                    banned.insert(t.to_string());
                }
            }
        }
        // Candidates: effective adds; a device that left needs an add after each of its leaves.
        let mut chosen: BTreeMap<&str, usize> = BTreeMap::new();
        let mut removed = banned.clone();
        let mut adds: HashMap<&str, Vec<usize>> = HashMap::new();
        for (i, op) in self.ops.iter().enumerate() {
            if let Some(d) = added_device(op) {
                if eff[i] {
                    adds.entry(d).or_default().push(i);
                }
            }
        }
        for (d, v) in &adds {
            if banned.contains(*d) {
                continue;
            }
            let ls = leaves.get(d).map(|v| v.as_slice()).unwrap_or(&[]);
            if !ls.iter().all(|&l| v.iter().any(|&a| self.anc[a].get(l))) {
                removed.insert(d.to_string());
                continue;
            }
            let best = *v.iter().max_by(|&&a, &&b| (&self.hlcs[a], &self.hashes[a]).cmp(&(&self.hlcs[b], &self.hashes[b]))).unwrap();
            chosen.insert(d, best);
        }
        for d in leaves.keys() {
            if !chosen.contains_key(d) {
                removed.insert(d.to_string());
            }
        }
        // Over the member limit (concurrent adds): keep the most senior.
        if chosen.len() > MAX_MEMBERS {
            let sen = self.seniority();
            let mut v: Vec<(&str, usize)> = chosen.iter().map(|(d, i)| (*d, *i)).collect();
            v.sort_by_key(|(d, i)| (sen.get(d).map(|s| (s.0, Some(s.1), s.2)).unwrap_or((u32::MAX, None, "")), &self.hlcs[*i], self.hashes[*i].as_str()));
            chosen = v.into_iter().take(MAX_MEMBERS).collect();
        }
        // Renames: LWW by (hlc, hash); a device rename must be later than the add its record comes from.
        let mut group_name = String::new();
        let mut gn_key: Option<(&Hlc, &str)> = None;
        let mut dn: HashMap<&str, ((&Hlc, &str), &str)> = HashMap::new();
        for (d, &i) in &chosen {
            dn.insert(d, ((&self.hlcs[i], self.hashes[i].as_str()), self.ops[i].device.as_ref().unwrap().name.as_str()));
        }
        for (i, op) in self.ops.iter().enumerate() {
            if !eff[i] {
                continue;
            }
            let key = (&self.hlcs[i], self.hashes[i].as_str());
            match op.op {
                OpKind::Create => {
                    if gn_key.is_none_or(|k| key > k) {
                        group_name = op.group_name.clone().unwrap();
                        gn_key = Some(key);
                    }
                }
                OpKind::Rename => {
                    if let Some(n) = &op.group_name {
                        if gn_key.is_none_or(|k| key > k) {
                            group_name = n.clone();
                            gn_key = Some(key);
                        }
                    }
                    if let Some(d) = &op.device {
                        if let Some(e) = dn.get_mut(d.device_id.as_str()) {
                            if key > e.0 {
                                *e = (key, d.name.as_str());
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        let mut members: BTreeMap<String, DeviceRecord> = BTreeMap::new();
        for (d, &i) in &chosen {
            let mut rec = self.ops[i].device.clone().unwrap();
            rec.name = dn[d].1.to_string();
            members.insert(d.to_string(), rec);
        }
        let mut referenced = BTreeSet::new();
        for op in &self.ops {
            for p in &op.prev {
                referenced.insert(p.clone());
            }
        }
        let heads: Vec<String> = self.hashes.iter().filter(|h| !referenced.contains(*h)).cloned().collect::<BTreeSet<_>>().into_iter().collect();
        self.view = View { members, removed, banned, group_name, heads, effective: eff, applied };
    }

    // ---- queries

    pub fn group_id(&self) -> &str {
        &self.group_id
    }
    pub fn group_name(&self) -> &str {
        &self.view.group_name
    }
    pub fn members(&self) -> Vec<DeviceRecord> {
        self.view.members.values().cloned().collect()
    }
    pub fn member(&self, device_id: &str) -> Option<&DeviceRecord> {
        self.view.members.get(device_id)
    }
    pub fn is_member(&self, device_id: &str) -> bool {
        self.view.members.contains_key(device_id)
    }
    pub fn removed(&self) -> Vec<String> {
        self.view.removed.iter().cloned().collect()
    }
    pub fn is_removed(&self, device_id: &str) -> bool {
        self.view.removed.contains(device_id)
    }
    /// Removed by another device (not just left): it cannot be added again with the same keys.
    pub fn is_banned(&self, device_id: &str) -> bool {
        self.view.banned.contains(device_id)
    }
    pub fn heads(&self) -> &[String] {
        &self.view.heads
    }
    /// All accepted ops in topological order (what a new member receives).
    pub fn ops(&self) -> &[GroupOp] {
        &self.ops
    }
    /// What a removed device needs to learn its removal: the effective `remove` ops that target it plus their causal
    /// ancestors, in log order (nothing created later, nothing unrelated). Empty unless `device_id` is removed.
    pub fn removal_proof(&self, device_id: &str) -> Vec<GroupOp> {
        if !self.is_removed(device_id) {
            return vec![];
        }
        let mut keep = BitSet::with_len(self.ops.len());
        for (i, op) in self.ops.iter().enumerate() {
            if op.op == OpKind::Remove && op.target.as_deref() == Some(device_id) && self.view.applied.get(i).copied().unwrap_or(false) {
                keep.set(i);
                keep.union(&self.anc[i]);
            }
        }
        self.ops.iter().enumerate().filter(|(i, _)| keep.get(*i)).map(|(_, o)| o.clone()).collect()
    }
    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }
    /// Largest HLC in the log (to seed the local clock after a restart).
    pub fn max_hlc(&self) -> Option<&Hlc> {
        self.hlcs.iter().max()
    }

    /// Devices that `device_id` added (valid `add` ops signed by it), oldest first, for the "lost device" cutoff list.
    pub fn added_by(&self, device_id: &str) -> Vec<AddedBy> {
        let mut v: Vec<AddedBy> = self
            .ops
            .iter()
            .enumerate()
            .filter(|(_, o)| o.op == OpKind::Add && o.by == device_id)
            .map(|(i, o)| {
                let d = o.device.as_ref().unwrap();
                let name = self.view.members.get(&d.device_id).map(|m| m.name.clone()).unwrap_or_else(|| d.name.clone());
                AddedBy { device_id: d.device_id.clone(), name, at: self.hlcs[i].ms, hlc: o.hlc.clone() }
            })
            .collect();
        v.sort_by(|a, b| a.hlc.cmp(&b.hlc));
        v
    }

    // ---- local actions (refused unless the signer is a current member)

    fn make(&mut self, id: &Identity, clock: &mut Clock, wall_ms: u64, body: OpBody) -> Result<GroupOp> {
        if !self.is_member(&id.device_id()) {
            return Err(Error::Group("this device is not a member".into()));
        }
        // The new op must be later than everything in its past (backdated ops are ignored).
        if let Some(h) = self.max_hlc() {
            let _ = clock.observe(h, u64::MAX / 2);
        }
        let op = GroupOp::sign(id, &self.group_id, &clock.now(wall_ms), self.view.heads.clone(), body)?;
        self.insert(op.clone(), Some(wall_ms))?;
        Ok(op)
    }

    pub fn add(&mut self, id: &Identity, clock: &mut Clock, wall_ms: u64, device: DeviceRecord) -> Result<GroupOp> {
        device.validate()?;
        if self.is_member(&device.device_id) {
            return Err(Error::Group("already a member".into()));
        }
        if self.is_banned(&device.device_id) {
            return Err(Error::Group("removed devices must pair again with new keys".into()));
        }
        if self.view.members.len() >= MAX_MEMBERS {
            return Err(Error::Limit("group is full (32 devices)".into()));
        }
        self.make(id, clock, wall_ms, OpBody::Add { device })
    }

    pub fn remove(&mut self, id: &Identity, clock: &mut Clock, wall_ms: u64, target: &str, cutoff_hlc: Option<String>) -> Result<GroupOp> {
        if !self.is_member(target) {
            return Err(Error::Group("not a member".into()));
        }
        if let Some(c) = &cutoff_hlc {
            Hlc::parse(c)?;
        }
        self.make(id, clock, wall_ms, OpBody::Remove { target: target.to_string(), cutoff_hlc })
    }

    /// This device leaves: signs a `remove` of itself (others drop it once they get the op; it may pair again later).
    pub fn leave(&mut self, id: &Identity, clock: &mut Clock, wall_ms: u64) -> Result<GroupOp> {
        let me = id.device_id();
        self.remove(id, clock, wall_ms, &me, None)
    }

    pub fn rename_device(&mut self, id: &Identity, clock: &mut Clock, wall_ms: u64, device: DeviceRecord) -> Result<GroupOp> {
        device.validate()?;
        if !self.is_member(&device.device_id) {
            return Err(Error::Group("not a member".into()));
        }
        self.make(id, clock, wall_ms, OpBody::RenameDevice { device })
    }

    pub fn rename_group(&mut self, id: &Identity, clock: &mut Clock, wall_ms: u64, group_name: &str) -> Result<GroupOp> {
        self.make(id, clock, wall_ms, OpBody::RenameGroup { group_name: group_name.to_string() })
    }

    #[cfg(test)]
    fn is_effective(&self, op: &GroupOp) -> bool {
        let i = self.index[&op.hash().unwrap()];
        self.view.effective[i]
    }
}

fn added_device(op: &GroupOp) -> Option<&str> {
    match op.op {
        OpKind::Create | OpKind::Add => op.device.as_ref().map(|d| d.device_id.as_str()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const T0: u64 = 1_765_000_000_000;

    struct Dev {
        id: std::rc::Rc<Identity>,
        clock: Clock,
        g: Option<Group>,
    }

    impl Dev {
        fn new() -> Dev {
            let id = std::rc::Rc::new(Identity::generate());
            let clock = Clock::new(&id.device_id());
            Dev { id, clock, g: None }
        }
        fn rec(&self, name: &str) -> DeviceRecord {
            DeviceRecord {
                device_id: self.id.device_id(),
                box_pub: self.id.box_pub(),
                name: name.into(),
                platform: "linux".into(),
                kind: "desktop".into(),
                created_at: T0,
            }
        }
        fn did(&self) -> String {
            self.id.device_id()
        }
        fn g(&self) -> &Group {
            self.g.as_ref().unwrap()
        }
        fn gm(&mut self) -> &mut Group {
            self.g.as_mut().unwrap()
        }
    }

    fn founder() -> Dev {
        let mut a = Dev::new();
        let rec = a.rec("A");
        a.g = Some(Group::create(&a.id, rec, "My devices", &mut a.clock, T0).unwrap());
        a
    }

    /// `from` adds `to` and `to` gets a copy of `from`'s log.
    fn admit(from: &mut Dev, to: &mut Dev, wall: u64) {
        let rec = to.rec("X");
        let (id, clock) = (&from.id, &mut from.clock);
        from.g.as_mut().unwrap().add(id, clock, wall, rec).unwrap();
        let g = from.g.as_ref().unwrap();
        to.g = Some(Group::from_ops(g.group_id(), g.ops(), Some(wall)).unwrap());
    }

    fn sync(a: &mut Dev, b: &mut Dev) {
        let ao = a.g().ops().to_vec();
        let bo = b.g().ops().to_vec();
        a.gm().merge(&bo, None);
        b.gm().merge(&ao, None);
    }

    fn ids(v: Vec<DeviceRecord>) -> Vec<String> {
        v.into_iter().map(|d| d.device_id).collect()
    }

    #[test]
    fn create_add_remove_rename() {
        let mut a = founder();
        let mut b = Dev::new();
        admit(&mut a, &mut b, T0 + 1);
        assert_eq!(a.g().members().len(), 2);
        assert_eq!(b.g().members().len(), 2);
        assert!(b.g().is_member(&b.did()));
        let rec = b.rec("Laptop");
        let (id, c) = (&b.id, &mut b.clock);
        b.g.as_mut().unwrap().rename_device(id, c, T0 + 2, rec).unwrap();
        let (id, c) = (&b.id, &mut b.clock);
        b.g.as_mut().unwrap().rename_group(id, c, T0 + 2, "Home").unwrap();
        sync(&mut a, &mut b);
        assert_eq!(a.g().member(&b.did()).unwrap().name, "Laptop");
        assert_eq!(a.g().group_name(), "Home");
        let bid = b.did();
        let (id, c) = (&a.id, &mut a.clock);
        a.g.as_mut().unwrap().remove(id, c, T0 + 3, &bid, None).unwrap();
        assert!(!a.g().is_member(&bid));
        assert!(a.g().is_removed(&bid));
        assert_eq!(a.g().added_by(&a.did()).len(), 1);
        // Persist and reload.
        let st = a.g().to_state();
        let g2 = Group::from_state(&serde_json::from_str(&serde_json::to_string(&st).unwrap()).unwrap()).unwrap();
        assert_eq!(ids(g2.members()), ids(a.g().members()));
        assert_eq!(g2.heads(), a.g().heads());
    }

    #[test]
    fn forged_signature_rejected() {
        let mut a = founder();
        let x = Dev::new();
        let (id, c) = (&a.id, &mut a.clock);
        let mut op = GroupOp::sign(id, a.g.as_ref().unwrap().group_id(), &c.now(T0 + 5), a.g.as_ref().unwrap().heads().to_vec(), OpBody::Add { device: x.rec("X") }).unwrap();
        op.device.as_mut().unwrap().name = "Evil".into();
        assert!(matches!(a.gm().insert(op, Some(T0 + 5)), Err(Error::BadSignature)));
        assert_eq!(a.g().members().len(), 1);
    }

    #[test]
    fn wrong_group_id_rejected() {
        let mut a = founder();
        let other = founder();
        let op = other.g.as_ref().unwrap().ops()[0].clone();
        assert!(matches!(a.gm().insert(op, Some(T0)), Err(Error::Group(_))));
    }

    #[test]
    fn unknown_signer_rejected() {
        let mut a = founder();
        let mut x = Dev::new();
        let y = Dev::new();
        let heads = a.g().heads().to_vec();
        let gid = a.g().group_id().to_string();
        let op = GroupOp::sign(&x.id, &gid, &x.clock.now(T0 + 1), heads, OpBody::Add { device: y.rec("Y") }).unwrap();
        assert!(matches!(a.gm().insert(op, Some(T0 + 1)), Err(Error::Group(_))));
    }

    #[test]
    fn second_create_and_oversize_rejected() {
        let mut a = founder();
        let gid = a.g().group_id().to_string();
        let mut x = Dev::new();
        let op = GroupOp::sign(&x.id, &gid, &x.clock.now(T0), vec![], OpBody::Create { device: x.rec("X"), group_name: "G".into() }).unwrap();
        assert!(a.gm().insert(op, Some(T0)).is_err());
        // Oversize: 70 prev entries (> MAX_PREV) or a huge op.
        let heads: Vec<String> = (0..70).map(|i| b32::encode(&[i as u8; 32])).collect();
        let op = GroupOp::sign(&a.id, &gid, &a.clock.now(T0 + 1), heads, OpBody::RenameGroup { group_name: "G".into() }).unwrap();
        assert!(matches!(a.gm().insert(op, Some(T0 + 1)), Err(Error::Limit(_))));
        let heads = a.g().heads().to_vec();
        let op = GroupOp::sign(&a.id, &gid, &a.clock.now(T0 + 1), heads, OpBody::RenameGroup { group_name: "G".repeat(5000) }).unwrap();
        assert!(matches!(a.gm().insert(op, Some(T0 + 1)), Err(Error::Limit(_))));
    }

    #[test]
    fn clock_skew_rejected() {
        let mut a = founder();
        let x = Dev::new();
        let gid = a.g().group_id().to_string();
        let heads = a.g().heads().to_vec();
        let mut far = Clock::new(&a.did());
        let op = GroupOp::sign(&a.id, &gid, &far.now(T0 + 2 * crate::hlc::MAX_SKEW_MS), heads, OpBody::Add { device: x.rec("X") }).unwrap();
        assert!(matches!(a.gm().insert(op, Some(T0)), Err(Error::ClockSkew)));
    }

    #[test]
    fn removed_device_cannot_readd_itself() {
        let mut a = founder();
        let mut b = Dev::new();
        admit(&mut a, &mut b, T0 + 1);
        let bid = b.did();
        let (id, c) = (&a.id, &mut a.clock);
        a.g.as_mut().unwrap().remove(id, c, T0 + 2, &bid, None).unwrap();
        // b tries to add itself (self-add is malformed) ...
        let gid = a.g().group_id().to_string();
        let heads = a.g().heads().to_vec();
        let op = GroupOp::sign(&b.id, &gid, &b.clock.now(T0 + 3), heads.clone(), OpBody::Add { device: b.rec("B") }).unwrap();
        assert!(a.gm().insert(op, Some(T0 + 3)).is_err());
        // ... or gets a new device it controls (after seeing the remove) to add it back: not effective.
        let mut b2 = Dev::new();
        let op = GroupOp::sign(&b.id, &gid, &b.clock.now(T0 + 3), heads, OpBody::Add { device: b2.rec("B2") }).unwrap();
        a.gm().insert(op.clone(), Some(T0 + 3)).unwrap();
        assert!(!a.g().is_effective(&op));
        assert!(!a.g().is_member(&b2.did()));
        let heads = a.g().heads().to_vec();
        let op = GroupOp::sign(&b2.id, &gid, &b2.clock.now(T0 + 4), heads, OpBody::Add { device: b.rec("B") }).unwrap();
        a.gm().insert(op, Some(T0 + 4)).unwrap();
        assert!(!a.g().is_member(&bid));
        // The local API refuses it outright.
        let rec = b.rec("B");
        let (id, c) = (&a.id, &mut a.clock);
        assert!(a.g.as_mut().unwrap().add(id, c, T0 + 5, rec).is_err());
    }

    #[test]
    fn removal_proof_is_the_remove_and_its_past_only() {
        let mut a = founder();
        let mut b = Dev::new();
        let mut c = Dev::new();
        admit(&mut a, &mut b, T0 + 1);
        let stale = b.g().ops().to_vec();
        admit(&mut a, &mut c, T0 + 2);
        let bid = b.did();
        assert!(a.g().removal_proof(&bid).is_empty(), "members get nothing");
        let (id, cl) = (&a.id, &mut a.clock);
        a.g.as_mut().unwrap().remove(id, cl, T0 + 3, &bid, None).unwrap();
        // Later ops (a new device, a rename) are not part of the proof.
        let d = Dev::new();
        let (id, cl) = (&a.id, &mut a.clock);
        a.g.as_mut().unwrap().add(id, cl, T0 + 4, d.rec("D")).unwrap();
        let (id, cl) = (&a.id, &mut a.clock);
        a.g.as_mut().unwrap().rename_group(id, cl, T0 + 5, "Secret name").unwrap();
        let proof = a.g().removal_proof(&bid);
        assert_eq!(proof.len(), 4, "create, add B, add C, remove B");
        assert!(proof.iter().all(|o| o.device.as_ref().is_none_or(|r| r.device_id != d.did()) && o.group_name.as_deref() != Some("Secret name")));
        assert!(a.g().removal_proof(&c.did()).is_empty());
        assert!(a.g().removal_proof(&d.did()).is_empty());
        // B, with the log it had, learns it was removed from the proof alone.
        b.g = Some(Group::from_ops(a.g().group_id(), &stale, None).unwrap());
        assert!(b.g().is_member(&bid));
        let (added, refused) = b.gm().merge(&proof, Some(T0 + 6));
        assert_eq!((added, refused), (2, 0));
        assert!(!b.g().is_member(&bid));
        assert!(b.g().is_removed(&bid));
    }

    #[test]
    fn remove_beats_concurrent_add() {
        // A, B, C members. B adds X; A (who saw it) removes X; C concurrently (never saw B's add) adds X too.
        let mut a = founder();
        let mut b = Dev::new();
        let mut c = Dev::new();
        admit(&mut a, &mut b, T0 + 1);
        admit(&mut a, &mut c, T0 + 2);
        sync(&mut a, &mut b);
        let x = Dev::new();
        let (id, cl) = (&b.id, &mut b.clock);
        b.g.as_mut().unwrap().add(id, cl, T0 + 3, x.rec("X")).unwrap();
        sync(&mut a, &mut b);
        let (id, cl) = (&a.id, &mut a.clock);
        a.g.as_mut().unwrap().remove(id, cl, T0 + 4, &x.did(), None).unwrap();
        let (id, cl) = (&c.id, &mut c.clock);
        c.g.as_mut().unwrap().add(id, cl, T0 + 9, x.rec("X")).unwrap();
        assert!(c.g().is_member(&x.did()));
        sync(&mut a, &mut c);
        sync(&mut b, &mut c);
        sync(&mut a, &mut b);
        for d in [&a, &b, &c] {
            assert!(!d.g().is_member(&x.did()));
            assert_eq!(d.g().members().len(), 3);
        }
    }

    #[test]
    fn cutoff_voids_later_adds_and_their_children() {
        // A founder; A adds S (to be stolen). Before loss S adds L (legit). After loss S adds E; E adds F.
        let mut a = founder();
        let mut s = Dev::new();
        admit(&mut a, &mut s, T0 + 10);
        let mut l = Dev::new();
        admit(&mut s, &mut l, T0 + 20);
        sync(&mut a, &mut s);
        let mut e = Dev::new();
        admit(&mut s, &mut e, T0 + 100);
        let f = Dev::new();
        let (id, cl) = (&e.id, &mut e.clock);
        e.g.as_mut().unwrap().add(id, cl, T0 + 110, f.rec("F")).unwrap();
        sync(&mut s, &mut e);
        assert_eq!(s.g().members().len(), 5);
        // A removes S with cutoff at T0+50 (concurrently; A has not seen E or F yet).
        let sid = s.did();
        let cutoff = format!("{:013}.0000.{}", T0 + 50, sid);
        let (id, cl) = (&a.id, &mut a.clock);
        a.g.as_mut().unwrap().remove(id, cl, T0 + 200, &sid, Some(cutoff)).unwrap();
        sync(&mut a, &mut s);
        sync(&mut a, &mut e);
        sync(&mut a, &mut l);
        for d in [&a, &s, &e, &l] {
            let m = d.g().members();
            assert!(d.g().is_member(&l.did()), "add before the cutoff stays");
            assert!(!d.g().is_member(&sid));
            assert!(!d.g().is_member(&e.did()), "add after the cutoff is void");
            assert!(!d.g().is_member(&f.did()), "child of a void add is gone");
            assert_eq!(m.len(), 2);
        }
        let ab = a.g().added_by(&sid);
        assert_eq!(ab.len(), 2);
        assert!(ab[0].at < ab[1].at);
    }

    #[test]
    fn voided_remover_cannot_void_others() {
        // E (added by stolen S after the cutoff) removes A with a cutoff; once E is void, that remove does nothing.
        let mut a = founder();
        let mut b = Dev::new();
        admit(&mut a, &mut b, T0 + 5);
        let mut s = Dev::new();
        admit(&mut a, &mut s, T0 + 10);
        let mut e = Dev::new();
        admit(&mut s, &mut e, T0 + 100);
        let aid = a.did();
        let (id, cl) = (&e.id, &mut e.clock);
        e.g.as_mut().unwrap().remove(id, cl, T0 + 120, &aid, Some(format!("{:013}.0000.{}", T0, aid))).unwrap();
        let sid = s.did();
        let (id, cl) = (&b.id, &mut b.clock);
        b.g.as_mut().unwrap().merge(a.g.as_ref().unwrap().ops(), None);
        b.g.as_mut().unwrap().remove(id, cl, T0 + 200, &sid, Some(format!("{:013}.0000.{}", T0 + 50, sid))).unwrap();
        sync(&mut b, &mut e);
        sync(&mut a, &mut b);
        for d in [&a, &b] {
            assert!(d.g().is_member(&aid));
            assert!(d.g().is_member(&b.did()));
            assert!(!d.g().is_member(&e.did()));
            assert_eq!(d.g().members().len(), 2);
        }
    }

    #[test]
    fn pending_until_prev_known_and_limit() {
        let mut a = founder();
        let mut b = Dev::new();
        admit(&mut a, &mut b, T0 + 1);
        let ops = a.g().ops().to_vec();
        let mut fresh = Group::empty(a.g().group_id());
        assert!(!fresh.insert(ops[1].clone(), None).unwrap());
        assert_eq!(fresh.pending_count(), 1);
        assert!(fresh.insert(ops[0].clone(), None).unwrap());
        assert_eq!(fresh.pending_count(), 0);
        assert_eq!(fresh.members().len(), 2);
        // from_ops refuses a log with a missing prev.
        assert!(Group::from_ops(a.g().group_id(), &ops[1..], None).is_err());
    }

    #[test]
    fn member_limit() {
        let mut a = founder();
        for i in 0..(MAX_MEMBERS - 1) {
            let x = Dev::new();
            let (id, cl) = (&a.id, &mut a.clock);
            a.g.as_mut().unwrap().add(id, cl, T0 + i as u64, x.rec("X")).unwrap();
        }
        assert_eq!(a.g().members().len(), MAX_MEMBERS);
        let x = Dev::new();
        let (id, cl) = (&a.id, &mut a.clock);
        assert!(matches!(a.g.as_mut().unwrap().add(id, cl, T0 + 99, x.rec("X")), Err(Error::Limit(_))));
    }

    impl Dev {
        fn do_add(&mut self, rec: DeviceRecord, wall: u64) -> Result<GroupOp> {
            let (id, cl) = (&self.id, &mut self.clock);
            self.g.as_mut().unwrap().add(id, cl, wall, rec)
        }
        fn do_remove(&mut self, target: &str, cutoff: Option<String>, wall: u64) -> Result<GroupOp> {
            let (id, cl) = (&self.id, &mut self.clock);
            self.g.as_mut().unwrap().remove(id, cl, wall, target, cutoff)
        }
        fn do_rename_group(&mut self, name: &str, wall: u64) -> Result<GroupOp> {
            let (id, cl) = (&self.id, &mut self.clock);
            self.g.as_mut().unwrap().rename_group(id, cl, wall, name)
        }
        fn do_leave(&mut self, wall: u64) -> Result<GroupOp> {
            let (id, cl) = (&self.id, &mut self.clock);
            self.g.as_mut().unwrap().leave(id, cl, wall)
        }
    }

    fn cutoff_at(ms: u64, dev: &str) -> String {
        format!("{ms:013}.0000.{dev}")
    }

    /// Every device sees every op; all must agree.
    fn sync_all(devs: &mut [&mut Dev]) {
        let mut all = vec![];
        for d in devs.iter() {
            all.extend(d.g().ops().iter().cloned());
        }
        for d in devs.iter_mut() {
            d.gm().merge(&all, None);
        }
        let first = summary(devs[0].g());
        for d in devs.iter() {
            assert_eq!(summary(d.g()), first);
        }
    }

    #[test]
    fn leave_is_seen_by_others_and_device_can_pair_again() {
        let mut a = founder();
        let mut b = Dev::new();
        admit(&mut a, &mut b, T0 + 1);
        let bid = b.did();
        b.do_leave(T0 + 2).unwrap();
        assert!(!b.g().is_member(&bid));
        // The leave (plus its past) is all A needs.
        let proof = b.g().removal_proof(&bid);
        assert!(proof.iter().any(|o| o.op == OpKind::Remove && o.by == bid && o.target.as_deref() == Some(bid.as_str())));
        a.gm().merge(&proof, Some(T0 + 3));
        assert!(!a.g().is_member(&bid));
        assert!(a.g().is_removed(&bid) && !a.g().is_banned(&bid));
        assert_eq!(a.g().removal_proof(&bid).len(), proof.len());
        // Pairing again works: A adds B (after the leave), B gets the log and is a member; its new ops count.
        admit(&mut a, &mut b, T0 + 4);
        assert!(a.g().is_member(&bid) && b.g().is_member(&bid));
        assert!(!a.g().is_removed(&bid));
        b.do_rename_group("After", T0 + 5).unwrap();
        sync(&mut a, &mut b);
        assert_eq!(a.g().group_name(), "After");
        // A device removed by another one is different: it cannot be added again.
        let mut c = Dev::new();
        admit(&mut a, &mut c, T0 + 6);
        let cid = c.did();
        a.do_remove(&cid, None, T0 + 7).unwrap();
        assert!(a.g().is_banned(&cid));
        assert!(a.do_add(c.rec("C"), T0 + 8).is_err());
    }

    #[test]
    fn concurrent_leave_and_ops_of_the_leaver() {
        // B renames the group on one branch and leaves on another it never merged: the unseen rename is void.
        let mut a = founder();
        let mut b = Dev::new();
        admit(&mut a, &mut b, T0 + 1);
        let mut b2 = Dev { id: b.id.clone(), clock: b.clock.clone(), g: Some(b.g().clone()) };
        b2.do_rename_group("Ghost", T0 + 2).unwrap();
        b.do_leave(T0 + 3).unwrap();
        sync_all(&mut [&mut a, &mut b, &mut b2]);
        assert_eq!(a.g().group_name(), "My devices");
        assert_eq!(a.g().members().len(), 1);
    }

    #[test]
    fn removed_device_cannot_act_before_it_hears_of_removal() {
        // A, B, S members. A removes S. S, not knowing, adds E, removes B and renames the group; E removes A.
        let mut a = founder();
        let mut b = Dev::new();
        let mut s = Dev::new();
        admit(&mut a, &mut b, T0 + 1);
        admit(&mut a, &mut s, T0 + 2);
        sync(&mut a, &mut b);
        let (sid, bid, aid) = (s.did(), b.did(), a.did());
        a.do_remove(&sid, None, T0 + 3).unwrap();
        let mut e = Dev::new();
        admit(&mut s, &mut e, T0 + 4);
        s.do_remove(&bid, None, T0 + 5).unwrap();
        s.do_rename_group("Stolen", T0 + 6).unwrap();
        sync(&mut s, &mut e);
        e.do_remove(&aid, None, T0 + 7).unwrap();
        sync_all(&mut [&mut a, &mut b, &mut s, &mut e]);
        let g = a.g();
        assert!(g.is_member(&aid) && g.is_member(&bid));
        assert!(!g.is_member(&sid) && !g.is_member(&e.did()));
        assert_eq!(g.members().len(), 2);
        assert_eq!(g.group_name(), "My devices");
        assert!(g.is_banned(&sid));
    }

    #[test]
    fn mutual_removal_keeps_exactly_one() {
        // Two members remove each other at once: the senior (founder) stays, on every device, in any order.
        let mut a = founder();
        let mut b = Dev::new();
        admit(&mut a, &mut b, T0 + 1);
        let (aid, bid) = (a.did(), b.did());
        a.do_remove(&bid, None, T0 + 2).unwrap();
        b.do_remove(&aid, None, T0 + 3).unwrap();
        sync_all(&mut [&mut a, &mut b]);
        assert_eq!(ids(a.g().members()), vec![aid.clone()]);
        // Among three: B and C remove each other; A is untouched; exactly one of B, C stays (the earlier added).
        let mut a = founder();
        let mut b = Dev::new();
        let mut c = Dev::new();
        admit(&mut a, &mut b, T0 + 1);
        admit(&mut a, &mut c, T0 + 2);
        sync(&mut a, &mut b);
        let (bid, cid) = (b.did(), c.did());
        // C's remove has the earlier HLC; seniority (B was added first) decides, not the self-reported time.
        c.do_remove(&bid, None, T0 + 3).unwrap();
        b.do_remove(&cid, None, T0 + 9).unwrap();
        sync_all(&mut [&mut a, &mut b, &mut c]);
        assert!(a.g().is_member(&a.did()) && a.g().is_member(&bid) && !a.g().is_member(&cid));
    }

    #[test]
    fn cutoff_undoes_seen_removes_and_renames_of_a_stolen_device() {
        // S is stolen at T0+50. The thief removes L and renames the group; A sees both, then removes S with a cutoff.
        let mut a = founder();
        let mut l = Dev::new();
        let mut s = Dev::new();
        admit(&mut a, &mut l, T0 + 10);
        admit(&mut a, &mut s, T0 + 20);
        let lid = l.did();
        s.do_remove(&lid, None, T0 + 60).unwrap();
        s.do_rename_group("Thief", T0 + 61).unwrap();
        sync(&mut a, &mut s);
        assert!(!a.g().is_member(&lid));
        assert_eq!(a.g().group_name(), "Thief");
        let sid = s.did();
        a.do_remove(&sid, Some(cutoff_at(T0 + 50, &sid)), T0 + 100).unwrap();
        sync_all(&mut [&mut a, &mut s, &mut l]);
        assert!(a.g().is_member(&lid), "the thief's remove is undone");
        assert!(!a.g().is_member(&sid));
        assert_eq!(a.g().group_name(), "My devices");
        assert_eq!(a.g().members().len(), 2);
    }

    #[test]
    fn lost_device_with_unknown_time_voids_all_it_did() {
        // The "Lost device -> Earlier" choice sends cutoff 0 (format of ui/assets/devicesui.js lostFlow).
        let mut a = founder();
        let mut s = Dev::new();
        admit(&mut a, &mut s, T0 + 1);
        let mut l = Dev::new();
        admit(&mut s, &mut l, T0 + 2);
        sync(&mut a, &mut s);
        assert_eq!(a.g().members().len(), 3);
        let sid = s.did();
        a.do_remove(&sid, Some(format!("{}.0000.{sid}", "0".repeat(13))), T0 + 3).unwrap();
        assert_eq!(ids(a.g().members()), vec![a.did()]);
    }

    #[test]
    fn backdated_op_is_ignored() {
        // S signs an add stamped before its parents (to slip under a cutoff): ignored everywhere.
        let mut a = founder();
        let mut s = Dev::new();
        admit(&mut a, &mut s, T0 + 100);
        let gid = a.g().group_id().to_string();
        let heads = s.g().heads().to_vec();
        let e = Dev::new();
        let mut old = Clock::new(&s.did());
        let op = GroupOp::sign(&s.id, &gid, &old.now(T0 + 5), heads, OpBody::Add { device: e.rec("E") }).unwrap();
        a.gm().insert(op.clone(), Some(T0 + 200)).unwrap();
        assert!(!a.g().is_effective(&op));
        assert!(!a.g().is_member(&e.did()));
        // The local API never backdates: even with a clock behind the log it signs after the heads.
        let mut s2 = Dev { id: s.id.clone(), clock: Clock::new(&s.did()), g: Some(a.g().clone()) };
        let op = s2.do_add(Dev::new().rec("F"), T0).unwrap();
        assert!(s2.g().is_effective(&op));
    }

    #[test]
    fn same_device_added_twice_at_once_converges() {
        let mut a = founder();
        let mut b = Dev::new();
        let mut c = Dev::new();
        admit(&mut a, &mut b, T0 + 1);
        admit(&mut a, &mut c, T0 + 2);
        sync(&mut a, &mut b);
        let x = Dev::new();
        let other = Dev::new();
        let mut r1 = x.rec("From B");
        let mut r2 = x.rec("From C");
        r2.box_pub = other.id.box_pub();
        r1.created_at = T0 + 1;
        b.do_add(r1, T0 + 5).unwrap();
        c.do_add(r2, T0 + 5).unwrap();
        let ops: Vec<GroupOp> = [a.g().ops(), b.g().ops(), c.g().ops()].concat();
        let gid = a.g().group_id().to_string();
        let mut seen: Option<DeviceRecord> = None;
        for k in 0..4 {
            let mut v = ops.clone();
            let len = v.len();
            v.rotate_left(k * 3 % len);
            if k % 2 == 1 {
                v.reverse();
            }
            let g = Group::from_ops(&gid, &v, None).unwrap();
            let rec = g.member(&x.did()).unwrap().clone();
            assert_eq!(*seen.get_or_insert(rec.clone()), rec);
        }
    }

    #[test]
    fn member_limit_with_concurrent_adds() {
        let mut a = founder();
        let mut b = Dev::new();
        let mut c = Dev::new();
        admit(&mut a, &mut b, T0 + 1);
        admit(&mut a, &mut c, T0 + 2);
        for i in 0..(MAX_MEMBERS - 4) {
            a.do_add(Dev::new().rec("X"), T0 + 3 + i as u64).unwrap();
        }
        sync(&mut a, &mut b);
        sync(&mut a, &mut c);
        assert_eq!(a.g().members().len(), MAX_MEMBERS - 1);
        // B and C each add one more at the same time: 33 effective adds, 32 members everywhere.
        let (x, y) = (Dev::new(), Dev::new());
        b.do_add(x.rec("X"), T0 + 100).unwrap();
        c.do_add(y.rec("Y"), T0 + 101).unwrap();
        assert!(matches!(b.do_add(Dev::new().rec("Z"), T0 + 102), Err(Error::Limit(_))));
        sync_all(&mut [&mut a, &mut b, &mut c]);
        assert_eq!(a.g().members().len(), MAX_MEMBERS);
        assert!(a.g().is_member(&x.did()), "the earlier add is kept");
        assert!(!a.g().is_member(&y.did()));
        assert!(matches!(a.do_add(Dev::new().rec("Z"), T0 + 103), Err(Error::Limit(_))));
    }

    /// `n` chained renames of the group signed by `d` on top of `g`'s heads (not inserted).
    fn spam(d: &mut Dev, g: &Group, n: usize, wall: u64) -> Vec<GroupOp> {
        let mut heads = g.heads().to_vec();
        let mut out = vec![];
        for i in 0..n {
            let op = GroupOp::sign(&d.id, g.group_id(), &d.clock.now(wall + i as u64), heads, OpBody::RenameGroup { group_name: format!("Spam {i}") }).unwrap();
            heads = vec![op.hash().unwrap()];
            out.push(op);
        }
        out
    }

    #[test]
    fn log_cap_cannot_be_used_up_by_one_member_and_removal_stays_possible() {
        let mut a = founder();
        let mut s = Dev::new();
        admit(&mut a, &mut s, T0 + 1);
        // 2,500 renames from one device: only its share is taken, the rest refused.
        let ops = spam(&mut s, a.g(), 2_500, T0 + 10);
        let (added, refused) = a.gm().merge(&ops, Some(T0 + 10_000));
        assert!(added > 50 && added < 400, "{added}");
        // The rest is refused (or waits on a refused op, up to the pending limit).
        assert_eq!(added + refused + a.g().pending_count(), 2_500);
        // Everyone else can still add, rename and remove; the spammer can be removed.
        let b = Dev::new();
        a.do_add(b.rec("B"), T0 + 10_001).unwrap();
        a.do_rename_group("Fine", T0 + 10_002).unwrap();
        a.do_remove(&s.did(), None, T0 + 10_003).unwrap();
        assert!(!a.g().is_member(&s.did()));
        assert_eq!(a.g().group_name(), "Fine");

        // Fill the whole 1 MB with renames from many members: adds are refused, removes still fit (own reserve).
        let mut a = founder();
        let mut devs: Vec<Dev> = vec![];
        for i in 0..(MAX_LOG_BYTES / MAX_SIGNER_BYTES + 2) {
            let mut d = Dev::new();
            admit(&mut a, &mut d, T0 + 1 + i as u64);
            devs.push(d);
        }
        let mut wall = T0 + 1_000;
        for d in devs.iter_mut() {
            let ops = spam(d, a.g(), 400, wall);
            wall += 1_000;
            a.gm().merge(&ops, Some(wall));
        }
        assert!(matches!(a.do_add(Dev::new().rec("N"), wall), Err(Error::Limit(_))));
        for d in &devs[..5] {
            a.do_remove(&d.did(), None, wall + 1).unwrap();
        }
        assert_eq!(a.g().members().len(), devs.len() + 1 - 5);
    }

    #[test]
    fn many_ops_and_removes_evaluate_quickly() {
        let mut a = founder();
        let mut devs: Vec<Dev> = vec![];
        for i in 0..30 {
            let mut d = Dev::new();
            admit(&mut a, &mut d, T0 + 1 + i);
            devs.push(d);
        }
        for d in devs.iter_mut() {
            sync_all(&mut [&mut a, d]);
        }
        // Each of 30 devices removes the next one concurrently (a long chain of conflicts) plus 1,500 renames.
        let ids: Vec<String> = devs.iter().map(|d| d.did()).collect();
        for (i, d) in devs.iter_mut().enumerate() {
            let t = &ids[(i + 1) % ids.len()];
            d.do_remove(t, Some(cutoff_at(T0 + 20, t)), T0 + 100).unwrap();
            let g = d.g().clone();
            let ops = spam(d, &g, 50, T0 + 200);
            d.gm().merge(&ops, Some(T0 + 1_000));
        }
        let mut all: Vec<GroupOp> = a.g().ops().to_vec();
        for d in &devs {
            all.extend(d.g().ops().iter().cloned());
        }
        let t = std::time::Instant::now();
        let g = Group::from_ops(a.g().group_id(), &all, None).unwrap();
        assert!(t.elapsed() < std::time::Duration::from_secs(5), "{:?}", t.elapsed());
        assert!(g.is_member(&a.did()));
        assert!(!g.members().is_empty());
    }

    // ---- property tests: random histories converge regardless of delivery order.

    #[derive(Debug, Clone)]
    enum Act {
        Add { actor: usize },
        Remove { actor: usize, target: usize, cutoff_back: Option<u64> },
        Rename { actor: usize },
        Sync { a: usize, b: usize },
        /// `actor` adds `target` again (only possible after `target` left: pairing again).
        Readd { actor: usize, target: usize },
    }

    fn act() -> impl Strategy<Value = Act> {
        prop_oneof![
            3 => (0usize..8).prop_map(|actor| Act::Add { actor }),
            2 => (0usize..8, 0usize..8, proptest::option::of(0u64..40)).prop_map(|(actor, target, cutoff_back)| Act::Remove { actor, target, cutoff_back }),
            1 => (0usize..8).prop_map(|actor| Act::Rename { actor }),
            3 => (0usize..8, 0usize..8).prop_map(|(a, b)| Act::Sync { a, b }),
            1 => (0usize..8, 0usize..8).prop_map(|(actor, target)| Act::Readd { actor, target }),
        ]
    }

    /// Returns (groupId, every op, devices, whether any device left by itself).
    fn run(acts: &[Act]) -> (String, Vec<GroupOp>, Vec<Dev>, bool) {
        let mut left = false;
        let mut devs = vec![founder()];
        let gid = devs[0].g.as_ref().unwrap().group_id().to_string();
        let mut wall = T0;
        for a in acts {
            wall += 1;
            match a.clone() {
                Act::Add { actor } => {
                    let i = actor % devs.len();
                    if devs[i].g.as_ref().is_some_and(|g| g.is_member(&devs[i].did())) && devs.len() < 12 {
                        let mut n = Dev::new();
                        admit(&mut devs[i], &mut n, wall);
                        devs.push(n);
                    }
                }
                Act::Remove { actor, target, cutoff_back } => {
                    let i = actor % devs.len();
                    let t = devs[target % devs.len()].did();
                    let cutoff = cutoff_back.map(|b| format!("{:013}.0000.{}", wall - b, t));
                    let d = &mut devs[i];
                    let (id, cl) = (&d.id, &mut d.clock);
                    if let Some(g) = d.g.as_mut() {
                        if g.remove(id, cl, wall, &t, cutoff).is_ok() && t == id.device_id() {
                            left = true;
                        }
                    }
                }
                Act::Readd { actor, target } => {
                    let (i, t) = (actor % devs.len(), target % devs.len());
                    let tid = devs[t].did();
                    let ok = i != t && devs[i].g.as_ref().is_some_and(|g| g.is_member(&devs[i].did()) && !g.is_member(&tid) && g.is_removed(&tid) && !g.is_banned(&tid));
                    if ok {
                        let rec = devs[t].rec("Again");
                        let d = &mut devs[i];
                        let (id, cl) = (&d.id, &mut d.clock);
                        if d.g.as_mut().unwrap().add(id, cl, wall, rec).is_ok() {
                            let ops = d.g.as_ref().unwrap().ops().to_vec();
                            devs[t].g.as_mut().unwrap().merge(&ops, None);
                        }
                    }
                }
                Act::Rename { actor } => {
                    let i = actor % devs.len();
                    let d = &mut devs[i];
                    let (id, cl) = (&d.id, &mut d.clock);
                    if let Some(g) = d.g.as_mut() {
                        let _ = g.rename_group(id, cl, wall, &format!("G{wall}"));
                    }
                }
                Act::Sync { a, b } => {
                    let (a, b) = (a % devs.len(), b % devs.len());
                    if a != b {
                        let ao = devs[a].g.as_ref().unwrap().ops().to_vec();
                        let bo = devs[b].g.as_ref().unwrap().ops().to_vec();
                        devs[a].g.as_mut().unwrap().merge(&bo, None);
                        devs[b].g.as_mut().unwrap().merge(&ao, None);
                    }
                }
            }
        }
        let mut all: BTreeMap<String, GroupOp> = BTreeMap::new();
        for d in &devs {
            for op in d.g.as_ref().unwrap().ops() {
                all.insert(op.hash().unwrap(), op.clone());
            }
        }
        (gid, all.into_values().collect(), devs, left)
    }

    fn summary(g: &Group) -> (Vec<String>, Vec<String>, String, Vec<String>) {
        (ids(g.members()), g.removed(), g.group_name().to_string(), g.heads().to_vec())
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: 128, .. ProptestConfig::default() })]

        #[test]
        fn converges_in_any_order(acts in proptest::collection::vec(act(), 1..40), seed in any::<u64>()) {
            let (gid, ops, _, _) = run(&acts);
            let reference = Group::from_ops(&gid, &ops, None).unwrap();
            // Shuffle deterministically with the seed and insert one by one (pending handles out-of-order prevs).
            let mut shuffled = ops.clone();
            let mut s = seed | 1;
            for i in (1..shuffled.len()).rev() {
                s ^= s << 13; s ^= s >> 7; s ^= s << 17;
                shuffled.swap(i, (s % (i as u64 + 1)) as usize);
            }
            let g2 = Group::from_ops(&gid, &shuffled, None).unwrap();
            prop_assert_eq!(summary(&reference), summary(&g2));
            let mut rev = ops.clone();
            rev.reverse();
            let g3 = Group::from_ops(&gid, &rev, None).unwrap();
            prop_assert_eq!(summary(&reference), summary(&g3));
        }

        #[test]
        fn removed_never_member_and_full_sync_agrees(acts in proptest::collection::vec(act(), 1..40)) {
            let (gid, ops, mut devs, left) = run(&acts);
            let reference = Group::from_ops(&gid, &ops, None).unwrap();
            for r in reference.removed() {
                prop_assert!(!reference.is_member(&r));
            }
            // Removes alone (also two devices removing each other at once) never empty the group.
            prop_assert!(left || !reference.members().is_empty());
            prop_assert!(reference.members().len() <= MAX_MEMBERS);
            for d in devs.iter_mut() {
                d.gm().merge(&ops, None);
                prop_assert_eq!(summary(d.g()), summary(&reference));
            }
        }
    }
}
