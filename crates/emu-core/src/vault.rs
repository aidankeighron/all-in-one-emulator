//! S7 keys and firmware vault: the file format (at rest and in transit), the vault index and the `emumenu/vault/1`
//! messages. Pure: no networking, no tokio; streaming works chunk by chunk so a 400 MB firmware never sits in memory.
//!
//! File format "EMV1" (both at rest and in transit):
//!
//! ```text
//! "EMV1" | u32 BE header length (<= 4096) | header JSON | chunk 0 | chunk 1 | ... | chunk n-1
//! header = { v: 1, mode: "rest" | "sealed", epk?: <b64u X25519 ephemeral public>, noncePrefix: <b64u 16 B>,
//!            chunk: 1048576, size: <plain bytes> }
//! chunk i = XChaCha20-Poly1305(key, nonce = noncePrefix || u64 BE (i | 1<<63 on the last chunk),
//!                              aad = sha256("EMV1" | len | header JSON), plain bytes of chunk i)
//! ```
//!
//! The number and length of the chunks follow from the authenticated `size` (an empty file has one empty last chunk),
//! so truncation, a missing last chunk, reordering, extra bytes or any change to the header fail. Rest key = the
//! device's vault key (random, in the S5 secrets file). Sealed key = `HKDF-SHA256(X25519(epk_secret, boxPub),
//! info = "emv1-seal" || epk || boxPub || senderDeviceId)`, so only the device owning `boxPub` can open it, and only
//! when it believes it came from `senderDeviceId` (the authenticated QUIC peer, never a header field).
//!
//! Nothing here logs; errors never contain key material or file content.

use crate::{b64u_decode, b64u_encode, identity, random_array, Error, Result};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;
use std::io::{Read, Write};
use zeroize::{Zeroize, Zeroizing};

pub const MAGIC: &[u8; 4] = b"EMV1";
/// Plain bytes per chunk.
pub const CHUNK: usize = 1 << 20;
/// AEAD tag bytes per chunk.
pub const TAG: usize = 16;
pub const MAX_HEADER: usize = 4096;
/// Largest vault entry (firmware archives are a few hundred MB).
pub const MAX_SIZE: u64 = 4 << 30;
/// Largest keys file (real ones are a few KB).
pub const MAX_KEYS_SIZE: u64 = 1 << 20;
/// Most entries in one index.
pub const MAX_ENTRIES: usize = 256;
pub const TYPES: [&str; 3] = ["prod.keys", "title.keys", "firmware"];
const LAST: u64 = 1 << 63;

fn verr(m: &str) -> Error {
    Error::Invalid(format!("vault: {m}"))
}

// ---------------------------------------------------------------------------------------------------------------------
// Header

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Header {
    pub v: u32,
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epk: Option<String>,
    pub nonce_prefix: String,
    pub chunk: u64,
    pub size: u64,
}

/// Number of chunks for `size` plain bytes (an empty file still has one, empty, last chunk).
pub fn chunk_count(size: u64) -> u64 {
    if size == 0 {
        1
    } else {
        size.div_ceil(CHUNK as u64)
    }
}

/// Plain length of chunk `i`.
pub fn plain_len(size: u64, i: u64) -> usize {
    let start = i * CHUNK as u64;
    (size.saturating_sub(start)).min(CHUNK as u64) as usize
}

/// Total EMV1 bytes for `size` plain bytes with this header length (prelude + chunks).
pub fn sealed_len(size: u64, header_len: usize) -> u64 {
    8 + header_len as u64 + size + chunk_count(size) * TAG as u64
}

fn prelude(h: &Header) -> Result<(Vec<u8>, [u8; 32])> {
    let json = serde_json::to_vec(h).map_err(|_| verr("header"))?;
    if json.len() > MAX_HEADER {
        return Err(verr("header too large"));
    }
    let mut out = Vec::with_capacity(8 + json.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&(json.len() as u32).to_be_bytes());
    out.extend_from_slice(&json);
    let aad = crate::sha256(&out);
    Ok((out, aad))
}

/// Header length from the first 8 bytes (`"EMV1"` + u32 BE), checking the magic and the cap.
pub fn header_len(first8: &[u8; 8]) -> Result<usize> {
    if &first8[..4] != MAGIC {
        return Err(verr("not a vault file"));
    }
    let n = u32::from_be_bytes([first8[4], first8[5], first8[6], first8[7]]) as usize;
    if n == 0 || n > MAX_HEADER {
        return Err(verr("bad header length"));
    }
    Ok(n)
}

fn parse_header(first8: &[u8; 8], json: &[u8]) -> Result<(Header, [u8; 32], [u8; 16])> {
    if header_len(first8)? != json.len() {
        return Err(verr("bad header length"));
    }
    let h: Header = serde_json::from_slice(json).map_err(|_| verr("bad header"))?;
    if h.v != 1 || h.chunk != CHUNK as u64 || h.size > MAX_SIZE {
        return Err(verr("unsupported header"));
    }
    let prefix: [u8; 16] = b64u_decode(&h.nonce_prefix)?.try_into().map_err(|_| verr("bad nonce prefix"))?;
    let mut all = Vec::with_capacity(8 + json.len());
    all.extend_from_slice(first8);
    all.extend_from_slice(json);
    Ok((h, crate::sha256(&all), prefix))
}

fn nonce(prefix: &[u8; 16], i: u64, last: bool) -> XNonce {
    let mut n = [0u8; 24];
    n[..16].copy_from_slice(prefix);
    n[16..].copy_from_slice(&(if last { i | LAST } else { i }).to_be_bytes());
    XNonce::from(n)
}

fn seal_key(shared: &[u8; 32], epk: &[u8; 32], box_pub: &[u8; 32], sender: &str) -> Zeroizing<[u8; 32]> {
    let info = [&b"emv1-seal"[..], epk, box_pub, sender.as_bytes()].concat();
    let mut k = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, shared).expand(&info, k.as_mut()).expect("hkdf 32 bytes");
    k
}

// ---------------------------------------------------------------------------------------------------------------------
// Sealer (writing side)

/// Encrypts one EMV1 stream chunk by chunk. Write `prelude()` first, then `seal_next` for each chunk in order.
pub struct Sealer {
    aead: XChaCha20Poly1305,
    prefix: [u8; 16],
    aad: [u8; 32],
    prelude: Vec<u8>,
    size: u64,
    next: u64,
    count: u64,
}

impl fmt::Debug for Sealer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Sealer").field("size", &self.size).field("next", &self.next).finish_non_exhaustive()
    }
}

impl Sealer {
    fn new(key: &[u8; 32], mode: &str, epk: Option<String>, size: u64) -> Result<Sealer> {
        if size > MAX_SIZE {
            return Err(Error::Limit("vault entry too large".into()));
        }
        let prefix = random_array::<16>();
        let h = Header { v: 1, mode: mode.into(), epk, nonce_prefix: b64u_encode(&prefix), chunk: CHUNK as u64, size };
        let (prelude, aad) = prelude(&h)?;
        Ok(Sealer { aead: XChaCha20Poly1305::new(key.into()), prefix, aad, prelude, size, next: 0, count: chunk_count(size) })
    }

    /// At rest, under the device's vault key.
    pub fn rest(vault_key: &[u8; 32], size: u64) -> Result<Sealer> {
        Sealer::new(vault_key, "rest", None, size)
    }

    /// In transit, sealed to the receiving device's X25519 `box_pub`, from `sender_id` (this device).
    pub fn sealed(box_pub: &[u8; 32], sender_id: &str, size: u64) -> Result<Sealer> {
        let mut eph = Zeroizing::new(random_array::<32>());
        let secret = x25519_dalek::StaticSecret::from(*eph);
        eph.zeroize();
        let epk = x25519_dalek::PublicKey::from(&secret).to_bytes();
        let shared = secret.diffie_hellman(&x25519_dalek::PublicKey::from(*box_pub));
        if !shared.was_contributory() {
            return Err(verr("bad receiver key"));
        }
        let key = seal_key(shared.as_bytes(), &epk, box_pub, sender_id);
        Sealer::new(&key, "sealed", Some(b64u_encode(&epk)), size)
    }

    /// `"EMV1"`, header length and header JSON.
    pub fn prelude(&self) -> &[u8] {
        &self.prelude
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    /// Plain length the next chunk must have, or None when all chunks are sealed.
    pub fn next_plain_len(&self) -> Option<usize> {
        (self.next < self.count).then(|| plain_len(self.size, self.next))
    }

    pub fn finished(&self) -> bool {
        self.next >= self.count
    }

    /// Seal the next chunk (its length must be `next_plain_len()`).
    pub fn seal_next(&mut self, plain: &[u8]) -> Result<Vec<u8>> {
        let want = self.next_plain_len().ok_or_else(|| verr("too many chunks"))?;
        if plain.len() != want {
            return Err(verr("chunk length"));
        }
        let last = self.next + 1 == self.count;
        let ct = self
            .aead
            .encrypt(&nonce(&self.prefix, self.next, last), Payload { msg: plain, aad: &self.aad })
            .map_err(|_| verr("encrypt failed"))?;
        self.next += 1;
        Ok(ct)
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Opener (reading side)

/// Decrypts one EMV1 stream chunk by chunk, in order. `open_next` fails on any change; `finished()` must be true and
/// no bytes may follow for the stream to be complete.
pub struct Opener {
    aead: XChaCha20Poly1305,
    prefix: [u8; 16],
    aad: [u8; 32],
    size: u64,
    next: u64,
    count: u64,
}

impl fmt::Debug for Opener {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Opener").field("size", &self.size).field("next", &self.next).finish_non_exhaustive()
    }
}

impl Opener {
    fn from_key(key: &[u8; 32], h: &Header, aad: [u8; 32], prefix: [u8; 16]) -> Opener {
        Opener { aead: XChaCha20Poly1305::new(key.into()), prefix, aad, size: h.size, next: 0, count: chunk_count(h.size) }
    }

    /// An at-rest file under the vault key.
    pub fn rest(vault_key: &[u8; 32], first8: &[u8; 8], header_json: &[u8]) -> Result<Opener> {
        let (h, aad, prefix) = parse_header(first8, header_json)?;
        if h.mode != "rest" || h.epk.is_some() {
            return Err(verr("not an at-rest file"));
        }
        Ok(Opener::from_key(vault_key, &h, aad, prefix))
    }

    /// A stream sealed to this device (`box_secret`) by `sender_id` (the authenticated peer).
    pub fn sealed(box_secret: &[u8; 32], sender_id: &str, first8: &[u8; 8], header_json: &[u8]) -> Result<Opener> {
        let (h, aad, prefix) = parse_header(first8, header_json)?;
        if h.mode != "sealed" {
            return Err(verr("not a sealed stream"));
        }
        let epk: [u8; 32] = b64u_decode(h.epk.as_deref().ok_or_else(|| verr("no epk"))?)?.try_into().map_err(|_| verr("bad epk"))?;
        let secret = x25519_dalek::StaticSecret::from(*box_secret);
        let box_pub = x25519_dalek::PublicKey::from(&secret).to_bytes();
        let shared = secret.diffie_hellman(&x25519_dalek::PublicKey::from(epk));
        if !shared.was_contributory() {
            return Err(verr("bad epk"));
        }
        let key = seal_key(shared.as_bytes(), &epk, &box_pub, sender_id);
        Ok(Opener::from_key(&key, &h, aad, prefix))
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    /// Ciphertext length of the next chunk, or None when all chunks are open.
    pub fn next_ct_len(&self) -> Option<usize> {
        (self.next < self.count).then(|| plain_len(self.size, self.next) + TAG)
    }

    pub fn finished(&self) -> bool {
        self.next >= self.count
    }

    /// Open the next chunk. The plain bytes are zeroized when dropped.
    pub fn open_next(&mut self, ct: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        let want = self.next_ct_len().ok_or_else(|| verr("unexpected extra data"))?;
        if ct.len() != want {
            return Err(verr("truncated"));
        }
        let last = self.next + 1 == self.count;
        let p = self
            .aead
            .decrypt(&nonce(&self.prefix, self.next, last), Payload { msg: ct, aad: &self.aad })
            .map_err(|_| verr("a chunk failed authentication"))?;
        self.next += 1;
        Ok(Zeroizing::new(p))
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Blocking stream helpers (files; netd runs them on a blocking thread)

fn read_full<R: Read>(r: &mut R, buf: &mut [u8]) -> Result<()> {
    r.read_exact(buf).map_err(|e| if e.kind() == std::io::ErrorKind::UnexpectedEof { verr("truncated") } else { Error::Io(e.kind().to_string()) })
}

/// Read and check the prelude: returns (first 8 bytes, header JSON).
pub fn read_prelude<R: Read>(r: &mut R) -> Result<([u8; 8], Vec<u8>)> {
    let mut first8 = [0u8; 8];
    read_full(r, &mut first8)?;
    let n = header_len(&first8)?;
    let mut json = vec![0u8; n];
    read_full(r, &mut json)?;
    Ok((first8, json))
}

/// Encrypt exactly `size` bytes from `r` into `w` with `sealer`. Fails if `r` has fewer or more bytes. Returns the
/// sha256 of the plain bytes.
pub fn seal_stream<R: Read, W: Write>(mut sealer: Sealer, r: &mut R, w: &mut W) -> Result<[u8; 32]> {
    w.write_all(sealer.prelude())?;
    let mut h = Sha256::new();
    let mut buf = Zeroizing::new(vec![0u8; CHUNK]);
    while let Some(n) = sealer.next_plain_len() {
        read_full(r, &mut buf[..n]).map_err(|_| verr("the file is shorter than expected"))?;
        h.update(&buf[..n]);
        let ct = sealer.seal_next(&buf[..n])?;
        w.write_all(&ct)?;
    }
    let mut extra = [0u8; 1];
    if r.read(&mut extra)? != 0 {
        return Err(verr("the file is longer than expected"));
    }
    Ok(h.finalize().into())
}

/// Decrypt a whole stream from `r` (prelude already read into `opener`) into `w`. Fails on any change, truncation or
/// trailing bytes. Returns (sha256, size) of the plain bytes.
pub fn open_stream<R: Read, W: Write>(mut opener: Opener, r: &mut R, w: &mut W) -> Result<([u8; 32], u64)> {
    let mut h = Sha256::new();
    let mut buf = vec![0u8; CHUNK + TAG];
    while let Some(n) = opener.next_ct_len() {
        read_full(r, &mut buf[..n])?;
        let p = opener.open_next(&buf[..n])?;
        h.update(&p[..]);
        w.write_all(&p)?;
    }
    let mut extra = [0u8; 1];
    if r.read(&mut extra)? != 0 {
        return Err(verr("unexpected extra data"));
    }
    Ok((h.finalize().into(), opener.size()))
}

// ---------------------------------------------------------------------------------------------------------------------
// Index

/// One vault entry (`<configDir>/vault/index.json`). Never holds a key value: names, sizes, hashes only.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultEntry {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub size: u64,
    pub sha256: String,
    pub added_at: u64,
    /// `"local"` or the device id it came from.
    pub from: String,
    /// Sealed file name in `vault/` (`<id>.emv`).
    pub file: String,
}

/// An entry as shown to Node and to other members (no file name).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntryView {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub size: u64,
    pub sha256: String,
    pub added_at: u64,
    pub from: String,
}

/// `vault.remoteList` result (`VaultOffer` in the S7 spec).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VaultOffer {
    pub device_id: String,
    pub entries: Vec<EntryView>,
}

pub fn is_entry_id(s: &str) -> bool {
    s.len() == 16 && s.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn new_entry_id() -> String {
    crate::hex_encode(&random_array::<8>())
}

/// 1..80 characters, no control or bidi/zero-width spoofing characters, not blank.
pub fn valid_label(s: &str) -> bool {
    let n = s.chars().count();
    (1..=80).contains(&n) && !s.chars().any(|c| c.is_control() || identity::is_spoofing_char(c)) && !s.trim().is_empty()
}

/// 1..32 of `[0-9A-Za-z.+_ -]`.
pub fn valid_version(s: &str) -> bool {
    (1..=32).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'+' | b'_' | b' ' | b'-'))
}

pub fn max_size_for(kind: &str) -> u64 {
    if kind == "firmware" {
        MAX_SIZE
    } else {
        MAX_KEYS_SIZE
    }
}

fn check_common(id: &str, kind: &str, label: &str, version: Option<&str>, size: u64, sha256: &str, from: &str) -> Result<()> {
    if !is_entry_id(id) {
        return Err(verr("bad entry id"));
    }
    if !TYPES.contains(&kind) {
        return Err(verr("unknown type"));
    }
    if !valid_label(label) {
        return Err(verr("label must be 1..80 characters"));
    }
    if version.is_some_and(|v| !valid_version(v)) {
        return Err(verr("bad version"));
    }
    if size > max_size_for(kind) {
        return Err(Error::Limit("vault entry too large".into()));
    }
    if !crate::catalog::is_sha256_hex(sha256) {
        return Err(verr("bad sha256"));
    }
    if from != "local" && !identity::is_device_id(from) {
        return Err(verr("bad source"));
    }
    Ok(())
}

impl VaultEntry {
    pub fn validate(&self) -> Result<()> {
        check_common(&self.id, &self.kind, &self.label, self.version.as_deref(), self.size, &self.sha256, &self.from)?;
        if self.file != format!("{}.emv", self.id) {
            return Err(verr("bad file name"));
        }
        Ok(())
    }

    pub fn view(&self) -> EntryView {
        EntryView {
            id: self.id.clone(),
            kind: self.kind.clone(),
            label: self.label.clone(),
            version: self.version.clone(),
            size: self.size,
            sha256: self.sha256.clone(),
            added_at: self.added_at,
            from: self.from.clone(),
        }
    }

    pub fn is_keys(&self) -> bool {
        self.kind != "firmware"
    }
}

impl EntryView {
    pub fn validate(&self) -> Result<()> {
        check_common(&self.id, &self.kind, &self.label, self.version.as_deref(), self.size, &self.sha256, &self.from)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultIndex {
    pub schema_version: u32,
    pub entries: Vec<VaultEntry>,
}

impl Default for VaultIndex {
    fn default() -> Self {
        VaultIndex { schema_version: 1, entries: vec![] }
    }
}

impl VaultIndex {
    pub fn parse(bytes: &[u8]) -> Result<VaultIndex> {
        let ix: VaultIndex = serde_json::from_slice(bytes).map_err(|_| verr("bad index.json"))?;
        ix.validate()?;
        Ok(ix)
    }

    pub fn validate(&self) -> Result<()> {
        if self.schema_version != 1 {
            return Err(verr("unknown index schemaVersion"));
        }
        if self.entries.len() > MAX_ENTRIES {
            return Err(Error::Limit("too many vault entries".into()));
        }
        let mut ids = std::collections::HashSet::new();
        for e in &self.entries {
            e.validate()?;
            if !ids.insert(&e.id) {
                return Err(verr("duplicate entry id"));
            }
        }
        Ok(())
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        self.validate()?;
        let mut b = serde_json::to_vec_pretty(self).map_err(|_| verr("encode"))?;
        b.push(b'\n');
        Ok(b)
    }

    pub fn get(&self, id: &str) -> Option<&VaultEntry> {
        self.entries.iter().find(|e| e.id == id)
    }

    /// An entry of the same type and content (dedup on add/receive).
    pub fn find_same(&self, kind: &str, sha256: &str) -> Option<&VaultEntry> {
        self.entries.iter().find(|e| e.kind == kind && e.sha256 == sha256)
    }

    pub fn views(&self) -> Vec<EntryView> {
        self.entries.iter().map(|e| e.view()).collect()
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// emumenu/vault/1 messages (length-prefixed JSON frames, see `wire`; raw EMV1 bytes follow `send` and `accept`)

/// One request per bi stream; the dialer speaks first.
/// - `list` -> `offer`
/// - `get {entryId}` -> [`wait`] -> `send {entry}` + sealed EMV1 bytes -> (receiver) `done` | `error`; or `error`
/// - `push {entry}` (holder dials) -> `accept` (then the holder streams sealed EMV1 bytes -> `done` | `error`) | `have` | `error`
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum VaultMsg {
    List,
    Offer { entries: Vec<EntryView> },
    Get { entry_id: String },
    Push { entry: EntryView },
    Wait,
    Send { entry: EntryView },
    Accept,
    Have,
    Done,
    Error { code: String },
}

/// Error codes on the wire.
pub const CODES: [&str; 6] = ["unknown", "denied", "busy", "timeout", "bad", "not-member"];

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn data(n: usize) -> Vec<u8> {
        let mut v = vec![0u8; n];
        crate::random_bytes(&mut v);
        v
    }

    fn seal_rest(key: &[u8; 32], plain: &[u8]) -> Vec<u8> {
        let mut out = vec![];
        let sha = seal_stream(Sealer::rest(key, plain.len() as u64).unwrap(), &mut Cursor::new(plain), &mut out).unwrap();
        assert_eq!(sha, crate::sha256(plain));
        out
    }

    fn open_rest(key: &[u8; 32], file: &[u8]) -> Result<Vec<u8>> {
        let mut r = Cursor::new(file);
        let (f8, h) = read_prelude(&mut r)?;
        let mut out = vec![];
        let (sha, size) = open_stream(Opener::rest(key, &f8, &h)?, &mut r, &mut out)?;
        assert_eq!(sha, crate::sha256(&out));
        assert_eq!(size, out.len() as u64);
        Ok(out)
    }

    /// Offsets of the chunks in a file: (start, len).
    fn chunks_of(file: &[u8]) -> (usize, Vec<(usize, usize)>) {
        let f8: [u8; 8] = file[..8].try_into().unwrap();
        let hl = header_len(&f8).unwrap();
        let h: Header = serde_json::from_slice(&file[8..8 + hl]).unwrap();
        let mut off = 8 + hl;
        let mut v = vec![];
        for i in 0..chunk_count(h.size) {
            let n = plain_len(h.size, i) + TAG;
            v.push((off, n));
            off += n;
        }
        (8 + hl, v)
    }

    #[test]
    fn rest_round_trip_sizes() {
        let key = random_array::<32>();
        for n in [0, 1, 1000, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK - 5] {
            let plain = data(n);
            let file = seal_rest(&key, &plain);
            assert_eq!(file.len() as u64, sealed_len(n as u64, chunks_of(&file).0 - 8));
            assert_eq!(open_rest(&key, &file).unwrap(), plain, "size {n}");
            // The wrong key opens nothing.
            assert!(open_rest(&random_array::<32>(), &file).is_err());
        }
    }

    #[test]
    fn truncation_reorder_flip_header_swap_and_extra_bytes_fail() {
        let key = random_array::<32>();
        let plain = data(3 * CHUNK + 7);
        let file = seal_rest(&key, &plain);
        let (body, ch) = chunks_of(&file);
        assert_eq!(ch.len(), 4);
        // Truncated by one byte, and with the whole last chunk missing.
        assert!(open_rest(&key, &file[..file.len() - 1]).is_err());
        assert!(open_rest(&key, &file[..ch[3].0]).is_err());
        // Only the prelude.
        assert!(open_rest(&key, &file[..body]).is_err());
        // Two full-size chunks swapped.
        let mut sw = file.clone();
        let (a, b) = (ch[0], ch[1]);
        let c0 = file[a.0..a.0 + a.1].to_vec();
        let c1 = file[b.0..b.0 + b.1].to_vec();
        sw[a.0..a.0 + a.1].copy_from_slice(&c1);
        sw[b.0..b.0 + b.1].copy_from_slice(&c0);
        assert!(open_rest(&key, &sw).is_err());
        // A flipped byte anywhere in a chunk, or in the header.
        for pos in [ch[0].0, ch[2].0 + 500, file.len() - 1] {
            let mut f = file.clone();
            f[pos] ^= 1;
            assert!(open_rest(&key, &f).is_err(), "flip at {pos}");
        }
        let mut f = file.clone();
        let hpos = body - 3; // inside the header JSON
        f[hpos] ^= 0x01;
        assert!(open_rest(&key, &f).is_err());
        // Extra bytes after the last chunk.
        let mut f = file.clone();
        f.push(0);
        assert!(open_rest(&key, &f).is_err());
        // The header of another file of the same size (different nonce prefix): every chunk fails.
        let other = seal_rest(&key, &data(plain.len()));
        let mut f = other[..chunks_of(&other).0].to_vec();
        f.extend_from_slice(&file[body..]);
        assert!(open_rest(&key, &f).is_err());
        // A header that claims a smaller size (drop the last chunk and edit size): the aad differs, so it fails.
        let mut h: Header = serde_json::from_slice(&file[8..body]).unwrap();
        h.size = 3 * CHUNK as u64;
        let (pre, _) = prelude(&h).unwrap();
        let mut f = pre;
        f.extend_from_slice(&file[body..ch[3].0]);
        assert!(open_rest(&key, &f).is_err());
        // Not a vault file at all.
        assert!(open_rest(&key, b"PK\x03\x04 not a vault").is_err());
    }

    #[test]
    fn last_chunk_flag_is_checked() {
        // A chunk sealed as "not last" at the last position must fail: build a 2-chunk stream and a 1-chunk stream with
        // the same key and prefix, and splice the 2-chunk stream's first chunk into the 1-chunk position.
        let key = random_array::<32>();
        let prefix = random_array::<16>();
        let mk = |size: u64| {
            let h = Header { v: 1, mode: "rest".into(), epk: None, nonce_prefix: b64u_encode(&prefix), chunk: CHUNK as u64, size };
            let (pre, aad) = prelude(&h).unwrap();
            (pre, aad)
        };
        let (pre1, aad1) = mk(CHUNK as u64);
        let aead = XChaCha20Poly1305::new((&key).into());
        let plain = data(CHUNK);
        // Sealed with the last flag clear, but under the 1-chunk header's aad.
        let ct = aead.encrypt(&nonce(&prefix, 0, false), Payload { msg: &plain, aad: &aad1 }).unwrap();
        let mut f = pre1.clone();
        f.extend_from_slice(&ct);
        assert!(open_rest(&key, &f).is_err());
        let ct = aead.encrypt(&nonce(&prefix, 0, true), Payload { msg: &plain, aad: &aad1 }).unwrap();
        let mut f = pre1;
        f.extend_from_slice(&ct);
        assert_eq!(open_rest(&key, &f).unwrap(), plain);
    }

    #[test]
    fn sealed_to_x_opens_only_on_x_from_the_right_sender() {
        let x = crate::identity::Identity::generate();
        let y = crate::identity::Identity::generate();
        let sender = crate::identity::Identity::generate();
        let x_pub: [u8; 32] = crate::b32::decode_fixed::<32>(&x.box_pub()).unwrap();
        let plain = data(CHUNK + 33);
        let mut wire = vec![];
        seal_stream(Sealer::sealed(&x_pub, &sender.device_id(), plain.len() as u64).unwrap(), &mut Cursor::new(&plain), &mut wire).unwrap();
        let open = |secret: &[u8; 32], from: &str| -> Result<Vec<u8>> {
            let mut r = Cursor::new(&wire);
            let (f8, h) = read_prelude(&mut r)?;
            let mut out = vec![];
            open_stream(Opener::sealed(secret, from, &f8, &h)?, &mut r, &mut out)?;
            Ok(out)
        };
        assert_eq!(open(&x.box_secret(), &sender.device_id()).unwrap(), plain);
        assert!(open(&y.box_secret(), &sender.device_id()).is_err(), "Y cannot open what was sealed to X");
        assert!(open(&x.box_secret(), &y.device_id()).is_err(), "a different claimed sender fails");
        // A sealed stream is not an at-rest file and vice versa.
        let mut r = Cursor::new(&wire);
        let (f8, h) = read_prelude(&mut r).unwrap();
        assert!(Opener::rest(&random_array::<32>(), &f8, &h).is_err());
        let rest = seal_rest(&random_array::<32>(), b"abc");
        let mut r = Cursor::new(&rest);
        let (f8, h) = read_prelude(&mut r).unwrap();
        assert!(Opener::sealed(&x.box_secret(), &sender.device_id(), &f8, &h).is_err());
        // Low-order receiver keys are refused.
        assert!(Sealer::sealed(&[0u8; 32], &sender.device_id(), 1).is_err());
        // The plain text does not appear in the sealed stream.
        assert!(!wire.windows(32).any(|w| w == &plain[100..132]));
    }

    /// Lazily generated pseudo-random input (never held whole in memory).
    struct Gen {
        left: u64,
        state: u64,
        hash: Sha256,
    }
    impl Read for Gen {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = (buf.len() as u64).min(self.left) as usize;
            for c in buf[..n].chunks_mut(8) {
                self.state = self.state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                c.copy_from_slice(&self.state.to_le_bytes()[..c.len()]);
            }
            self.hash.update(&buf[..n]);
            self.left -= n as u64;
            Ok(n)
        }
    }
    /// Counts and hashes what is written, keeps nothing.
    struct Sink {
        n: u64,
        hash: Sha256,
        max_write: usize,
    }
    impl Write for Sink {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.n += b.len() as u64;
            self.hash.update(b);
            self.max_write = self.max_write.max(b.len());
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn streams_64_mib_chunk_by_chunk() {
        const SIZE: u64 = 64 << 20;
        let key = random_array::<32>();
        // Seal into a temp file through a sink-like writer: the writer only ever sees one chunk at a time.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.emv");
        let mut gen = Gen { left: SIZE, state: 7, hash: Sha256::new() };
        let mut f = std::io::BufWriter::new(std::fs::File::create(&path).unwrap());
        let sha = seal_stream(Sealer::rest(&key, SIZE).unwrap(), &mut gen, &mut f).unwrap();
        drop(f);
        assert_eq!(sha, <[u8; 32]>::from(gen.hash.finalize()));
        let flen = std::fs::metadata(&path).unwrap().len();
        let mut r = std::io::BufReader::new(std::fs::File::open(&path).unwrap());
        let (f8, h) = read_prelude(&mut r).unwrap();
        assert_eq!(flen, sealed_len(SIZE, h.len()));
        assert_eq!(chunk_count(SIZE), 64);
        let mut sink = Sink { n: 0, hash: Sha256::new(), max_write: 0 };
        let (sha2, size) = open_stream(Opener::rest(&key, &f8, &h).unwrap(), &mut r, &mut sink).unwrap();
        assert_eq!(size, SIZE);
        assert_eq!(sink.n, SIZE);
        assert_eq!(sha2, sha);
        assert_eq!(<[u8; 32]>::from(sink.hash.finalize()), sha);
        assert!(sink.max_write <= CHUNK, "plain text leaves the opener one chunk at a time");
    }

    #[test]
    fn rest_to_sealed_reseal_chunkwise() {
        // What netd does when sending: open the at-rest file chunk by chunk and seal each chunk to the receiver.
        let vk = random_array::<32>();
        let rx = crate::identity::Identity::generate();
        let tx = crate::identity::Identity::generate();
        let plain = data(2 * CHUNK + 9);
        let rest = seal_rest(&vk, &plain);
        let mut r = Cursor::new(&rest);
        let (f8, h) = read_prelude(&mut r).unwrap();
        let mut op = Opener::rest(&vk, &f8, &h).unwrap();
        let rx_pub = crate::b32::decode_fixed::<32>(&rx.box_pub()).unwrap();
        let mut se = Sealer::sealed(&rx_pub, &tx.device_id(), op.size()).unwrap();
        let mut wire = se.prelude().to_vec();
        while let Some(n) = op.next_ct_len() {
            let mut ct = vec![0u8; n];
            r.read_exact(&mut ct).unwrap();
            let p = op.open_next(&ct).unwrap();
            wire.extend(se.seal_next(&p).unwrap());
        }
        assert!(se.finished() && op.finished());
        let mut r = Cursor::new(&wire);
        let (f8, h) = read_prelude(&mut r).unwrap();
        let mut out = vec![];
        open_stream(Opener::sealed(&rx.box_secret(), &tx.device_id(), &f8, &h).unwrap(), &mut r, &mut out).unwrap();
        assert_eq!(out, plain);
    }

    #[test]
    fn sealer_and_opener_refuse_misuse() {
        let key = random_array::<32>();
        let mut s = Sealer::rest(&key, 10).unwrap();
        assert!(s.seal_next(&[0u8; 9]).is_err());
        s.seal_next(&[0u8; 10]).unwrap();
        assert!(s.finished());
        assert!(s.seal_next(&[]).is_err());
        assert!(Sealer::rest(&key, MAX_SIZE + 1).is_err());
        assert!(header_len(b"EMV1\0\0\0\0").is_err());
        assert!(header_len(b"EMV1\0\0\x10\x01").is_err());
        assert!(header_len(b"EMV2\0\0\0\x10").is_err());
        let d = format!("{s:?}");
        assert!(!d.contains(&b64u_encode(&key)));
    }

    fn entry() -> VaultEntry {
        let id = new_entry_id();
        VaultEntry {
            file: format!("{id}.emv"),
            id,
            kind: "prod.keys".into(),
            label: "Keys from my Switch".into(),
            version: None,
            size: 4321,
            sha256: crate::hex_encode(&random_array::<32>()),
            added_at: 1,
            from: "local".into(),
        }
    }

    #[test]
    fn index_codec_and_validation() {
        let mut ix = VaultIndex::default();
        ix.entries.push(entry());
        let mut fw = entry();
        fw.kind = "firmware".into();
        fw.label = "Firmware 19.0.1".into();
        fw.version = Some("19.0.1".into());
        fw.size = 400 << 20;
        fw.from = crate::identity::Identity::generate().device_id();
        ix.entries.push(fw);
        let b = ix.encode().unwrap();
        assert_eq!(VaultIndex::parse(&b).unwrap(), ix);
        let txt = String::from_utf8(b).unwrap();
        assert!(txt.contains("\"type\": \"prod.keys\"") && txt.contains("\"addedAt\""));
        // Bad entries are refused.
        let bad = |f: &dyn Fn(&mut VaultEntry)| {
            let mut e = entry();
            f(&mut e);
            e.validate().is_err()
        };
        assert!(bad(&|e| e.id = "XYZ".into()));
        assert!(bad(&|e| e.kind = "bios".into()));
        assert!(bad(&|e| e.label = "".into()));
        assert!(bad(&|e| e.label = "a\u{202E}b".into()));
        assert!(bad(&|e| e.label = "x".repeat(81)));
        assert!(bad(&|e| e.version = Some("1;rm".into())));
        assert!(bad(&|e| e.size = MAX_KEYS_SIZE + 1));
        assert!(bad(&|e| e.sha256 = "abc".into()));
        assert!(bad(&|e| e.from = "someone".into()));
        assert!(bad(&|e| e.file = "../x.emv".into()));
        let mut dup = VaultIndex::default();
        let e = entry();
        dup.entries.push(e.clone());
        dup.entries.push(e);
        assert!(dup.encode().is_err());
        assert!(VaultIndex::parse(br#"{"schemaVersion":2,"entries":[]}"#).is_err());
        assert!(VaultIndex::parse(br#"{"schemaVersion":1,"entries":[],"x":1}"#).is_err());
        let e = entry();
        assert!(ix.find_same(&e.kind, &e.sha256).is_none());
        assert_eq!(ix.views()[0].id, ix.entries[0].id);
    }

    #[test]
    fn messages_round_trip_and_reject_unknown() {
        let e = entry().view();
        for m in [
            VaultMsg::List,
            VaultMsg::Offer { entries: vec![e.clone()] },
            VaultMsg::Get { entry_id: e.id.clone() },
            VaultMsg::Push { entry: e.clone() },
            VaultMsg::Wait,
            VaultMsg::Send { entry: e.clone() },
            VaultMsg::Accept,
            VaultMsg::Have,
            VaultMsg::Done,
            VaultMsg::Error { code: "denied".into() },
        ] {
            let b = crate::wire::encode_json(&m).unwrap();
            assert_eq!(crate::wire::decode_json::<VaultMsg>(&b[4..]).unwrap(), m);
        }
        let get = serde_json::to_string(&VaultMsg::Get { entry_id: "0123456789abcdef".into() }).unwrap();
        assert_eq!(get, r#"{"t":"get","entryId":"0123456789abcdef"}"#);
        assert!(serde_json::from_str::<VaultMsg>(r#"{"t":"steal"}"#).is_err());
        assert!(serde_json::from_str::<VaultMsg>(r#"{"t":"get","entryId":"x","file":"y"}"#).is_err());
        let mut v = e.clone();
        v.label = "\u{2066}x".into();
        assert!(v.validate().is_err());
    }
}
