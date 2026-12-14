//! Transfer bookkeeping for `emumenu/blob/1` (no I/O): 8 MiB chunks with a sha256 per chunk, the `<dest>.part.json`
//! sidecar that makes a download resumable across restarts, and the chunk scheduler shared by up to 3 sources.

use crate::{b64u_decode, b64u_encode, catalog::is_sha256_hex, Error, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, VecDeque};

pub const CHUNK_SIZE: u64 = 8 * 1024 * 1024;
/// Sources used at once by one job.
pub const MAX_SOURCES: usize = 3;
/// Largest file we transfer (chunk list must fit one frame: 64 hex + 3 bytes per chunk, < 1 MiB).
pub const MAX_SIZE: u64 = 15_000 * CHUNK_SIZE;

pub fn chunk_count(size: u64) -> usize {
    size.div_ceil(CHUNK_SIZE) as usize
}

/// (offset, length) of chunk `i`.
pub fn chunk_range(size: u64, i: usize) -> (u64, u64) {
    let off = i as u64 * CHUNK_SIZE;
    (off, CHUNK_SIZE.min(size.saturating_sub(off)))
}

/// Does `data` hash to `expected_hex`?
pub fn check_chunk(expected_hex: &str, data: &[u8]) -> bool {
    crate::hex_encode(&crate::sha256(data)) == expected_hex
}

/// Validate a chunk list received from a source for a file of `size`.
pub fn validate_chunk_list(size: u64, chunk_size: u64, hashes: &[String]) -> Result<()> {
    if chunk_size != CHUNK_SIZE {
        return Err(Error::Invalid("unsupported chunk size".into()));
    }
    if size > MAX_SIZE {
        return Err(Error::Limit("file too large".into()));
    }
    if hashes.len() != chunk_count(size) || !hashes.iter().all(|h| is_sha256_hex(h)) {
        return Err(Error::Invalid("bad chunk list".into()));
    }
    Ok(())
}

/// `<dest>.part.json`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PartFile {
    pub schema_version: u32,
    pub sha256: String,
    pub size: u64,
    pub chunk_size: u64,
    /// base64url bitset, bit i (LSB first in byte i/8) = chunk i written and verified.
    pub have: String,
    pub chunk_hashes: Vec<String>,
    pub sources: Vec<String>,
    pub bad_sources: Vec<String>,
}

impl PartFile {
    pub fn new(sha256: &str, size: u64, chunk_hashes: Vec<String>) -> Result<PartFile> {
        if !is_sha256_hex(sha256) {
            return Err(Error::Invalid("sha256".into()));
        }
        validate_chunk_list(size, CHUNK_SIZE, &chunk_hashes)?;
        let bits = vec![0u8; chunk_count(size).div_ceil(8)];
        Ok(PartFile { schema_version: 1, sha256: sha256.into(), size, chunk_size: CHUNK_SIZE, have: b64u_encode(&bits), chunk_hashes, sources: vec![], bad_sources: vec![] })
    }

    /// Parse a sidecar and check it describes `sha256`/`size`.
    pub fn decode(raw: &[u8], sha256: &str, size: u64) -> Result<PartFile> {
        let p: PartFile = serde_json::from_slice(raw).map_err(|_| Error::Invalid("bad sidecar".into()))?;
        if p.schema_version != 1 || p.sha256 != sha256 || p.size != size {
            return Err(Error::Invalid("sidecar is for another file".into()));
        }
        validate_chunk_list(size, p.chunk_size, &p.chunk_hashes)?;
        let bits = b64u_decode(&p.have)?;
        if bits.len() != chunk_count(size).div_ceil(8) {
            return Err(Error::Invalid("bad sidecar bitset".into()));
        }
        Ok(p)
    }

    pub fn encode(&self) -> Vec<u8> {
        serde_json::to_vec(self).unwrap_or_default()
    }

    fn bits(&self) -> Vec<u8> {
        b64u_decode(&self.have).unwrap_or_default()
    }

    pub fn has(&self, i: usize) -> bool {
        self.bits().get(i / 8).is_some_and(|b| b & (1 << (i % 8)) != 0)
    }

    pub fn set(&mut self, i: usize) {
        let mut b = self.bits();
        if let Some(x) = b.get_mut(i / 8) {
            *x |= 1 << (i % 8);
        }
        self.have = b64u_encode(&b);
    }

    pub fn missing(&self) -> Vec<usize> {
        (0..chunk_count(self.size)).filter(|&i| !self.has(i)).collect()
    }

    pub fn received(&self) -> u64 {
        (0..chunk_count(self.size)).filter(|&i| self.has(i)).map(|i| chunk_range(self.size, i).1).sum()
    }

    pub fn is_complete(&self) -> bool {
        self.missing().is_empty()
    }

    pub fn mark_bad(&mut self, device: &str) {
        if !self.bad_sources.iter().any(|d| d == device) {
            self.bad_sources.push(device.into());
        }
    }
}

/// Which chunk each source fetches next. Chunks handed out are "in flight" until `done` or `give_back`.
#[derive(Debug, Default)]
pub struct Scheduler {
    todo: VecDeque<usize>,
    in_flight: BTreeSet<usize>,
}

impl Scheduler {
    pub fn new(missing: Vec<usize>) -> Scheduler {
        Scheduler { todo: missing.into(), in_flight: BTreeSet::new() }
    }
    pub fn take(&mut self) -> Option<usize> {
        let i = self.todo.pop_front()?;
        self.in_flight.insert(i);
        Some(i)
    }
    pub fn done(&mut self, i: usize) {
        self.in_flight.remove(&i);
    }
    /// A chunk failed (bad hash, source gone): someone else fetches it first.
    pub fn give_back(&mut self, i: usize) {
        if self.in_flight.remove(&i) {
            self.todo.push_front(i);
        }
    }
    pub fn finished(&self) -> bool {
        self.todo.is_empty() && self.in_flight.is_empty()
    }
    pub fn idle(&self) -> bool {
        self.todo.is_empty()
    }
}

/// Up to `MAX_SOURCES` usable sources: candidates minus bad ones, online ones first, order otherwise kept.
pub fn pick_sources(candidates: &[(String, bool)], bad: &[String]) -> Vec<String> {
    let mut v: Vec<&(String, bool)> = candidates.iter().filter(|(d, _)| !bad.contains(d)).collect();
    v.sort_by_key(|(_, online)| !*online);
    v.into_iter().take(MAX_SOURCES).map(|(d, _)| d.clone()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hashes(n: usize) -> Vec<String> {
        (0..n).map(|i| crate::hex_encode(&crate::sha256(&[i as u8]))).collect()
    }

    #[test]
    fn chunk_math() {
        assert_eq!(chunk_count(0), 0);
        assert_eq!(chunk_count(1), 1);
        assert_eq!(chunk_count(CHUNK_SIZE), 1);
        assert_eq!(chunk_count(CHUNK_SIZE + 1), 2);
        assert_eq!(chunk_count(64 << 20), 8);
        assert_eq!(chunk_range(CHUNK_SIZE + 5, 1), (CHUNK_SIZE, 5));
        assert!(check_chunk(&crate::hex_encode(&crate::sha256(b"abc")), b"abc"));
        assert!(!check_chunk(&crate::hex_encode(&crate::sha256(b"abc")), b"abd"));
    }

    #[test]
    fn sidecar_roundtrip_and_resume() {
        let sha = "a".repeat(64);
        let size = 3 * CHUNK_SIZE + 10;
        let mut p = PartFile::new(&sha, size, hashes(4)).unwrap();
        assert_eq!(p.missing(), vec![0, 1, 2, 3]);
        p.set(0);
        p.set(3);
        p.mark_bad("dev");
        p.mark_bad("dev");
        assert_eq!(p.received(), CHUNK_SIZE + 10);
        let back = PartFile::decode(&p.encode(), &sha, size).unwrap();
        assert_eq!(back, p);
        assert_eq!(back.missing(), vec![1, 2]);
        assert_eq!(back.bad_sources, vec!["dev".to_string()]);
        assert!(PartFile::decode(&p.encode(), &"b".repeat(64), size).is_err());
        assert!(PartFile::decode(&p.encode(), &sha, size + 1).is_err());
        assert!(PartFile::decode(b"{}", &sha, size).is_err());
        assert!(PartFile::new(&sha, size, hashes(3)).is_err(), "wrong chunk count");
        let empty = PartFile::new(&sha, 0, vec![]).unwrap();
        assert!(empty.is_complete());
    }

    #[test]
    fn scheduler_and_sources() {
        let mut s = Scheduler::new(vec![0, 1, 2]);
        let a = s.take().unwrap();
        let b = s.take().unwrap();
        s.give_back(a);
        assert_eq!(s.take(), Some(a), "a failed chunk is fetched again first");
        s.done(a);
        s.done(b);
        assert!(!s.finished());
        let c = s.take().unwrap();
        assert!(s.idle());
        s.done(c);
        assert!(s.finished());
        let cands: Vec<(String, bool)> = vec![("x".into(), false), ("y".into(), true), ("z".into(), true), ("w".into(), true)];
        assert_eq!(pick_sources(&cands, &["z".into()]), vec!["y".to_string(), "w".into(), "x".into()]);
    }
}
