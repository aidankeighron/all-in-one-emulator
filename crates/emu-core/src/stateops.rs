//! Small shared state (marks, last played, watch positions): signed last-writer-wins ops per `(contentKey, field)`.
//!
//! Each device stamps its own changes with its HLC and signs them (`"emumenu-state-v1\0" || canon(op without sig)`,
//! with `value` embedded as its JSON text so watch positions may be floats). A store keeps only the winning op per key
//! plus a `SyncVector` (highest HLC covered per author). Sync is delta-state: a peer sends the ops whose HLC is above
//! the receiver's vector entry for their author, together with its own vector; the receiver merges them and then raises
//! its vector to the sender's. Invariant: a store covers (has an op on the same key with an HLC at least as high) every
//! op of author X up to `vector[X]`, so forwarding through any member converges.

use crate::hlc::{check_skew, Clock, Hlc};
use crate::{b64u_decode, b64u_encode, canon, identity, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const FIELDS: [&str; 3] = ["mark", "lastPlayedAt", "watch"];
pub const MAX_VALUE_BYTES: usize = 4096;
pub const MAX_OPS: usize = 200_000;
/// Ops per wire page (an op is at most ~4.5 KB of JSON).
pub const PAGE_OPS: usize = 200;
const CONTEXT: &[u8] = b"emumenu-state-v1\0";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StateOp {
    pub content_key: String,
    pub field: String,
    pub value: Value,
    pub hlc: String,
    pub by: String,
    pub sig: String,
}

pub type SyncVector = BTreeMap<String, String>;

impl StateOp {
    fn signing_bytes(&self) -> Result<Vec<u8>> {
        let value = serde_json::to_string(&self.value).map_err(|e| Error::Canon(e.to_string()))?;
        let v = serde_json::json!({ "contentKey": self.content_key, "field": self.field, "value": value, "hlc": self.hlc, "by": self.by });
        let mut out = CONTEXT.to_vec();
        out.extend(canon::to_vec(&v)?);
        Ok(out)
    }

    pub fn sign(id: &identity::Identity, hlc: &Hlc, content_key: &str, field: &str, value: Value) -> Result<StateOp> {
        let mut op = StateOp { content_key: content_key.into(), field: field.into(), value, hlc: hlc.to_string(), by: id.device_id(), sig: String::new() };
        op.check_shape()?;
        op.sig = b64u_encode(&id.sign(&op.signing_bytes()?));
        Ok(op)
    }

    fn check_shape(&self) -> Result<Hlc> {
        let bad = |m: &str| Err(Error::Invalid(format!("state op: {m}")));
        if self.content_key.is_empty() || self.content_key.len() > 128 || !self.content_key.bytes().all(|c| c.is_ascii_graphic()) {
            return bad("contentKey");
        }
        if !FIELDS.contains(&self.field.as_str()) {
            return bad("field");
        }
        if serde_json::to_vec(&self.value).map(|v| v.len()).unwrap_or(usize::MAX) > MAX_VALUE_BYTES {
            return bad("value too large");
        }
        let h = Hlc::parse(&self.hlc)?;
        if h.device != self.by {
            return bad("hlc device is not the author");
        }
        Ok(h)
    }

    /// Shape, skew (against `wall_ms`) and signature.
    pub fn verify(&self, wall_ms: u64) -> Result<Hlc> {
        let h = self.check_shape()?;
        check_skew(&h, wall_ms)?;
        let sig = b64u_decode(&self.sig).map_err(|_| Error::BadSignature)?;
        identity::verify(&self.by, &self.signing_bytes()?, &sig)?;
        Ok(h)
    }

    fn key(&self) -> (String, String) {
        (self.content_key.clone(), self.field.clone())
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateStore {
    pub schema_version: u32,
    pub vector: SyncVector,
    pub ops: Vec<StateOp>,
    #[serde(skip)]
    winners: BTreeMap<(String, String), usize>,
}

impl StateStore {
    pub fn new() -> StateStore {
        StateStore { schema_version: 1, ..Default::default() }
    }

    /// Rebuild the index after loading from disk (ops are trusted local data; bad ones are dropped).
    pub fn reindex(mut self) -> StateStore {
        self.schema_version = 1;
        let ops = std::mem::take(&mut self.ops);
        self.winners.clear();
        for op in ops {
            if op.check_shape().is_ok() {
                self.put(op);
            }
        }
        self
    }

    fn put(&mut self, op: StateOp) -> bool {
        let k = op.key();
        match self.winners.get(&k) {
            Some(&i) if self.ops[i].hlc >= op.hlc => false,
            Some(&i) => {
                self.ops[i] = op;
                true
            }
            None => {
                self.winners.insert(k, self.ops.len());
                self.ops.push(op);
                true
            }
        }
    }

    fn raise(&mut self, by: &str, hlc: &str) {
        let e = self.vector.entry(by.to_string()).or_default();
        if hlc > e.as_str() {
            *e = hlc.to_string();
        }
    }

    pub fn len(&self) -> usize {
        self.ops.len()
    }
    pub fn is_empty(&self) -> bool {
        self.ops.is_empty()
    }
    pub fn all(&self) -> &[StateOp] {
        &self.ops
    }
    pub fn get(&self, content_key: &str, field: &str) -> Option<&StateOp> {
        self.winners.get(&(content_key.to_string(), field.to_string())).map(|&i| &self.ops[i])
    }

    /// A local change: stamp, sign, store (always wins locally: the clock is above everything observed).
    pub fn local(&mut self, id: &identity::Identity, clock: &mut Clock, wall_ms: u64, content_key: &str, field: &str, value: Value) -> Result<StateOp> {
        if self.ops.len() >= MAX_OPS && self.get(content_key, field).is_none() {
            return Err(Error::Limit("too many state entries".into()));
        }
        let h = clock.now(wall_ms);
        let op = StateOp::sign(id, &h, content_key, field, value)?;
        self.put(op.clone());
        self.raise(&op.by, &op.hlc);
        Ok(op)
    }

    /// Ops the holder of `peer` does not cover yet.
    pub fn delta_for(&self, peer: &SyncVector) -> Vec<StateOp> {
        self.ops.iter().filter(|o| peer.get(&o.by).is_none_or(|v| o.hlc > *v)).cloned().collect()
    }

    /// Merge a delta plus the sender's vector. Ops by non-members (per `is_member`) and invalid ops are skipped (counted
    /// in the second value). Returns the ops that now win locally (to apply in the UI). Observes every accepted HLC.
    pub fn merge(&mut self, ops: Vec<StateOp>, sender_vector: &SyncVector, is_member: &dyn Fn(&str) -> bool, clock: &mut Clock, wall_ms: u64) -> (Vec<StateOp>, usize) {
        let mut won = vec![];
        let mut refused = 0;
        for op in ops {
            let h = match op.verify(wall_ms) {
                Ok(h) if is_member(&op.by) => h,
                _ => {
                    refused += 1;
                    continue;
                }
            };
            if self.ops.len() >= MAX_OPS && self.get(&op.content_key, &op.field).is_none() {
                refused += 1;
                continue;
            }
            let _ = clock.observe(&h, wall_ms);
            if self.put(op.clone()) {
                won.push(op);
            }
        }
        for (by, v) in sender_vector {
            if identity::is_device_id(by) && Hlc::parse(v).is_ok_and(|h| h.device == *by && check_skew(&h, wall_ms).is_ok()) {
                self.raise(by, v);
            }
        }
        (won, refused)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::Identity;
    use serde_json::json;

    struct Dev {
        id: Identity,
        clock: Clock,
        store: StateStore,
    }
    fn dev() -> Dev {
        let id = Identity::generate();
        let clock = Clock::new(&id.device_id());
        Dev { id, clock, store: StateStore::new() }
    }
    fn sync(from: &Dev, to: &mut Dev, wall: u64) -> Vec<StateOp> {
        let delta = from.store.delta_for(&to.store.vector);
        let v = from.store.vector.clone();
        to.store.merge(delta, &v, &|_| true, &mut to.clock, wall).0
    }

    #[test]
    fn lww_by_hlc_and_signatures() {
        let (mut a, mut b) = (dev(), dev());
        let wall = 1_700_000_000_000;
        a.store.local(&a.id, &mut a.clock, wall, "ck1", "mark", json!("star")).unwrap();
        let won = sync(&a, &mut b, wall);
        assert_eq!(won.len(), 1);
        assert_eq!(b.store.get("ck1", "mark").unwrap().value, json!("star"));
        // b answers later: wins everywhere
        b.store.local(&b.id, &mut b.clock, wall + 1, "ck1", "mark", json!(null)).unwrap();
        sync(&b, &mut a, wall + 1);
        assert_eq!(a.store.get("ck1", "mark").unwrap().value, json!(null));
        // Nothing new: empty delta, no winners
        assert!(sync(&a, &mut b, wall + 2).is_empty());
        // Floats in values are fine
        a.store.local(&a.id, &mut a.clock, wall + 3, "ck2", "watch", json!({"positionSec": 12.5, "durationSec": 3600.25, "watched": false})).unwrap();
        assert_eq!(sync(&a, &mut b, wall + 3).len(), 1);
        // Tampered value or unknown field is refused
        let mut op = a.store.get("ck2", "watch").unwrap().clone();
        op.value = json!({"positionSec": 1});
        let (won, refused) = b.store.merge(vec![op], &SyncVector::new(), &|_| true, &mut b.clock, wall);
        assert!(won.is_empty());
        assert_eq!(refused, 1);
        assert!(StateOp::sign(&a.id, &a.clock.now(wall), "ck", "secret", json!(1)).is_err());
        // Non-member ops are refused
        let c = dev();
        let mut c = c;
        c.store.local(&c.id, &mut c.clock, wall, "ck9", "mark", json!("star")).unwrap();
        let (won, refused) = b.store.merge(c.store.all().to_vec(), &c.store.vector, &|d| d != c.id.device_id(), &mut b.clock, wall);
        assert!(won.is_empty() && refused == 1);
    }

    #[test]
    fn fast_clock_does_not_win_forever() {
        let (mut fast, mut slow) = (dev(), dev());
        let wall = 1_700_000_000_000;
        fast.store.local(&fast.id, &mut fast.clock, wall + 600_000, "ck", "mark", json!("star")).unwrap();
        sync(&fast, &mut slow, wall);
        // slow's later change sorts after the fast op because its clock observed it
        slow.store.local(&slow.id, &mut slow.clock, wall + 1000, "ck", "mark", json!("backlog")).unwrap();
        sync(&slow, &mut fast, wall + 1000);
        assert_eq!(fast.store.get("ck", "mark").unwrap().value, json!("backlog"));
        assert_eq!(slow.store.get("ck", "mark").unwrap().value, json!("backlog"));
    }

    #[test]
    fn forwarding_converges() {
        // a -> b -> c chain with interleaved, overlapping writes; c never talks to a directly
        let (mut a, mut b, mut c) = (dev(), dev(), dev());
        let w = 1_700_000_000_000;
        for i in 0..20u64 {
            let key = format!("k{}", i % 5);
            a.store.local(&a.id, &mut a.clock, w + i, &key, "mark", json!(format!("a{i}"))).unwrap();
            if i % 3 == 0 {
                sync(&a, &mut b, w + i);
            }
            b.store.local(&b.id, &mut b.clock, w + i, &key, "lastPlayedAt", json!(i)).unwrap();
            if i % 4 == 0 {
                sync(&b, &mut c, w + i);
            }
            if i % 7 == 0 {
                sync(&c, &mut b, w + i);
            }
        }
        for _ in 0..2 {
            sync(&a, &mut b, w + 100);
            sync(&b, &mut c, w + 100);
            sync(&c, &mut b, w + 100);
            sync(&b, &mut a, w + 100);
        }
        let dump = |d: &Dev| {
            let mut v: Vec<_> = d.store.all().iter().map(|o| (o.content_key.clone(), o.field.clone(), o.hlc.clone())).collect();
            v.sort();
            v
        };
        assert_eq!(dump(&a), dump(&b));
        assert_eq!(dump(&b), dump(&c));
        assert_eq!(a.store.len(), 10);
        // Persist + reload keeps the index
        let raw = serde_json::to_string(&c.store).unwrap();
        let back = serde_json::from_str::<StateStore>(&raw).unwrap().reindex();
        assert_eq!(back.get("k1", "mark").unwrap(), c.store.get("k1", "mark").unwrap());
    }
}
