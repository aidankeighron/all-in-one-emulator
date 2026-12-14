//! "My devices": a hash-linked log of signed membership operations (`create`, `add`, `remove`, `rename`).
//!
//! Validation (per op, independent of local state so every device accepts the same ops): `v == 1`, right `groupId`,
//! fields match the op kind, canonical size <= 4 KB, HLC well-formed and signed by `by`, not more than 24 h ahead,
//! Ed25519 signature over the canonical op without `sig`, every `prev` known (else the op waits in `pending`, at most
//! 256), exactly one `create`, and the signer has a `create`/`add` in the op's causal past ("unknown signer" otherwise).
//! Log limit 1 MB.
//!
//! Membership (derived; the log is the truth):
//! - An op is *effective* when it is not voided and its signer is a member in the op's causal past (ancestors via
//!   `prev`), counting only effective ops there. The `create` is always effective.
//! - A device is a member when it has an effective, non-voided `create`/`add` and no effective `remove` targets it
//!   anywhere in the log. Removes win and are permanent.
//! - A `remove` with `cutoffHlc` voids the target's `add` ops with `hlc >= cutoffHlc`; anything that only those adds
//!   made valid stops being effective too (effectiveness is evaluated again with the voids applied). Cutoff removes are
//!   applied greedily in (hlc, hash) order, and only while every applied remove stays effective under all applied
//!   voids; a self-defeating one (its signer exists only through adds it or another applied remove voids) still removes
//!   its target but voids nothing. Deterministic for a given set of ops, whatever the arrival order.
//! - Renames (device name or group name) are last-writer-wins by HLC among effective renames.

use crate::hlc::{check_skew, Clock, Hlc};
use crate::identity::{self, Identity};
use crate::{b32, b64u_decode, b64u_encode, canon, sha256, Error, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};

pub const MAX_MEMBERS: usize = 32;
/// Distinct devices that may ever be added to one log (members + removed).
pub const MAX_DEVICES_EVER: usize = 64;
pub const MAX_LOG_BYTES: usize = 1 << 20;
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
    removed: BTreeSet<String>,
    group_name: String,
    heads: Vec<String>,
    effective: Vec<bool>,
    #[cfg_attr(not(test), allow(dead_code))]
    voided: Vec<bool>,
}

pub struct Group {
    group_id: String,
    ops: Vec<GroupOp>,     // accepted, topological order
    hashes: Vec<String>,   // hash of ops[i]
    hlcs: Vec<Hlc>,        // parsed hlc of ops[i]
    index: HashMap<String, usize>,
    anc: Vec<BitSet>,      // strict ancestors of ops[i]
    pending: HashMap<String, GroupOp>,
    bytes: usize,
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
            pending: HashMap::new(),
            bytes: 0,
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
        self.accept(op, h, size)?;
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
                let _ = self.accept(o, h, size);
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

    fn accept(&mut self, op: GroupOp, h: String, size: usize) -> Result<()> {
        if self.bytes + size > MAX_LOG_BYTES {
            return Err(Error::Limit("op log larger than 1 MB".into()));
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
        self.index.insert(h.clone(), self.ops.len());
        self.hashes.push(h);
        self.hlcs.push(hlc);
        self.anc.push(anc);
        self.ops.push(op);
        self.bytes += size;
        Ok(())
    }

    /// Effective flags for a given void set.
    fn effective(&self, voided: &[bool]) -> Vec<bool> {
        let n = self.ops.len();
        let mut eff = vec![false; n];
        // Per device: indices of its create/add ops and of removes that target it.
        let mut adds: HashMap<&str, Vec<usize>> = HashMap::new();
        let mut removes: HashMap<&str, Vec<usize>> = HashMap::new();
        for (i, op) in self.ops.iter().enumerate() {
            if let Some(d) = added_device(op) {
                adds.entry(d).or_default().push(i);
            }
            if op.op == OpKind::Remove {
                removes.entry(op.target.as_deref().unwrap()).or_default().push(i);
            }
        }
        for i in 0..n {
            let op = &self.ops[i];
            if op.op == OpKind::Create {
                eff[i] = true;
                continue;
            }
            if voided[i] {
                continue;
            }
            let anc = &self.anc[i];
            let by = op.by.as_str();
            let added = adds.get(by).is_some_and(|v| v.iter().any(|&j| anc.get(j) && eff[j] && !voided[j]));
            let removed = removes.get(by).is_some_and(|v| v.iter().any(|&j| anc.get(j) && eff[j]));
            eff[i] = added && !removed;
        }
        eff
    }

    /// Voids produced by the given cutoff removes.
    fn voids_for(&self, removes: &[usize]) -> Vec<bool> {
        let mut v = vec![false; self.ops.len()];
        for &j in removes {
            let op = &self.ops[j];
            let Some(cut) = op.cutoff_hlc.as_deref().and_then(|c| Hlc::parse(c).ok()) else { continue };
            let target = op.target.as_deref().unwrap();
            for (i, a) in self.ops.iter().enumerate() {
                if a.op == OpKind::Add && a.by == target && self.hlcs[i] >= cut {
                    v[i] = true;
                }
            }
        }
        v
    }

    /// Choose which cutoff removes apply. Greedy in (hlc, hash) order: a remove is applied only if, with its voids
    /// added to those already applied, every applied remove is still effective (a remove whose own signer would be
    /// voided by it, or by another applied remove, is self-defeating and only removes its target). Depends only on the
    /// set of ops, never on arrival order.
    fn choose_voids(&self) -> (Vec<bool>, Vec<bool>) {
        let n = self.ops.len();
        let mut applied: Vec<usize> = vec![];
        let mut voided = vec![false; n];
        let mut eff = self.effective(&voided);
        loop {
            let mut cands: Vec<usize> = (0..n)
                .filter(|&j| eff[j] && self.ops[j].op == OpKind::Remove && self.ops[j].cutoff_hlc.is_some() && !applied.contains(&j))
                .collect();
            cands.sort_by(|&a, &b| (&self.hlcs[a], &self.hashes[a]).cmp(&(&self.hlcs[b], &self.hashes[b])));
            let mut progressed = false;
            for j in cands {
                let mut trial = applied.clone();
                trial.push(j);
                let v = self.voids_for(&trial);
                let e = self.effective(&v);
                if trial.iter().all(|&r| e[r]) {
                    applied = trial;
                    voided = v;
                    eff = e;
                    progressed = true;
                    break;
                }
            }
            if !progressed {
                return (eff, voided);
            }
        }
    }

    fn recompute(&mut self) {
        let (eff, voided) = self.choose_voids();
        let mut removed = BTreeSet::new();
        for (i, op) in self.ops.iter().enumerate() {
            if eff[i] && op.op == OpKind::Remove {
                removed.insert(op.target.clone().unwrap());
            }
        }
        let mut members: BTreeMap<String, DeviceRecord> = BTreeMap::new();
        for (i, op) in self.ops.iter().enumerate() {
            if eff[i] && !voided[i] && matches!(op.op, OpKind::Create | OpKind::Add) {
                let d = op.device.as_ref().unwrap();
                if !removed.contains(&d.device_id) {
                    members.entry(d.device_id.clone()).or_insert_with(|| d.clone());
                }
            }
        }
        // Renames: LWW by (hlc, hash).
        let mut group_name = String::new();
        let mut gn_key: Option<(&Hlc, &str)> = None;
        let mut dn: HashMap<String, ((&Hlc, &str), String)> = HashMap::new();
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
                        let e = dn.entry(d.device_id.clone()).or_insert((key, d.name.clone()));
                        if key >= e.0 {
                            *e = (key, d.name.clone());
                        }
                    }
                }
                _ => {}
            }
        }
        for (id, (_, name)) in dn {
            if let Some(m) = members.get_mut(&id) {
                m.name = name;
            }
        }
        let mut referenced = BTreeSet::new();
        for op in &self.ops {
            for p in &op.prev {
                referenced.insert(p.clone());
            }
        }
        let heads: Vec<String> = self.hashes.iter().filter(|h| !referenced.contains(*h)).cloned().collect::<BTreeSet<_>>().into_iter().collect();
        self.view = View { members, removed, group_name, heads, effective: eff, voided };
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
            if op.op == OpKind::Remove && op.target.as_deref() == Some(device_id) && self.view.effective.get(i).copied().unwrap_or(false) {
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
        let op = GroupOp::sign(id, &self.group_id, &clock.now(wall_ms), self.view.heads.clone(), body)?;
        self.insert(op.clone(), Some(wall_ms))?;
        Ok(op)
    }

    pub fn add(&mut self, id: &Identity, clock: &mut Clock, wall_ms: u64, device: DeviceRecord) -> Result<GroupOp> {
        device.validate()?;
        if self.is_member(&device.device_id) {
            return Err(Error::Group("already a member".into()));
        }
        if self.is_removed(&device.device_id) {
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
        self.view.effective[i] && !self.view.voided[i]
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
        id: Identity,
        clock: Clock,
        g: Option<Group>,
    }

    impl Dev {
        fn new() -> Dev {
            let id = Identity::generate();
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

    // ---- property tests: random histories converge regardless of delivery order.

    #[derive(Debug, Clone)]
    enum Act {
        Add { actor: usize },
        Remove { actor: usize, target: usize, cutoff_back: Option<u64> },
        Rename { actor: usize },
        Sync { a: usize, b: usize },
    }

    fn act() -> impl Strategy<Value = Act> {
        prop_oneof![
            3 => (0usize..8).prop_map(|actor| Act::Add { actor }),
            2 => (0usize..8, 0usize..8, proptest::option::of(0u64..40)).prop_map(|(actor, target, cutoff_back)| Act::Remove { actor, target, cutoff_back }),
            1 => (0usize..8).prop_map(|actor| Act::Rename { actor }),
            3 => (0usize..8, 0usize..8).prop_map(|(a, b)| Act::Sync { a, b }),
        ]
    }

    fn run(acts: &[Act]) -> (String, Vec<GroupOp>, Vec<Dev>) {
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
                        let _ = g.remove(id, cl, wall, &t, cutoff);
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
        (gid, all.into_values().collect(), devs)
    }

    fn summary(g: &Group) -> (Vec<String>, Vec<String>, String, Vec<String>) {
        (ids(g.members()), g.removed(), g.group_name().to_string(), g.heads().to_vec())
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: 128, .. ProptestConfig::default() })]

        #[test]
        fn converges_in_any_order(acts in proptest::collection::vec(act(), 1..40), seed in any::<u64>()) {
            let (gid, ops, _) = run(&acts);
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
            let (gid, ops, mut devs) = run(&acts);
            let reference = Group::from_ops(&gid, &ops, None).unwrap();
            for r in reference.removed() {
                prop_assert!(!reference.is_member(&r));
            }
            prop_assert!(reference.members().len() <= MAX_MEMBERS);
            for d in devs.iter_mut() {
                d.gm().merge(&ops, None);
                prop_assert_eq!(summary(d.g()), summary(&reference));
            }
        }
    }
}
