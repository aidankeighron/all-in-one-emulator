//! Signed catalog of what a device offers to its group (S6). Built by netd from the items Node registers with
//! `serve.set`; never contains paths (file names are base names only) and never the keys/firmware vault.
//!
//! Signature: Ed25519 by the device over `"emumenu-catalog-v1\0" || canon(catalog without sig)`. A catalog larger than
//! one 1 MiB frame travels as pages (`CatalogPage`) that repeat the signature; the receiver reassembles and verifies.

use crate::{b64u_decode, b64u_encode, canon, identity, Error, Result};
use serde::{Deserialize, Serialize};

pub const MAX_ITEMS: usize = 50_000;
/// Items per page on the wire (worst-case item ~4 KB of JSON, so a page stays below the 1 MiB frame cap).
pub const PAGE_ITEMS: usize = 200;
const CONTEXT: &[u8] = b"emumenu-catalog-v1\0";
pub const KINDS: [&str; 3] = ["game", "movie", "episode"];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GameInfo {
    pub emulator: String,
    pub console: String,
    pub file_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub season: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub episode: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<u32>,
    pub file_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogItem {
    pub content_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    pub size: u64,
    pub kind: String,
    pub category_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub game: Option<GameInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media: Option<MediaInfo>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Catalog {
    pub schema_version: u32,
    pub device_id: String,
    pub generation: u64,
    pub items: Vec<CatalogItem>,
    pub sig: String,
}

/// One page of a catalog on the wire.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogPage {
    pub device_id: String,
    pub generation: u64,
    pub total: u32,
    pub offset: u32,
    pub items: Vec<CatalogItem>,
    pub sig: String,
}

/// A file name: base name only (no separators, not `.`/`..`, no control chars), 1..=255 bytes.
pub fn is_base_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 255
        && s != "."
        && s != ".."
        && !s.chars().any(|c| c == '/' || c == '\\' || c == ':' || c.is_control())
}

/// Lower-case 64-char hex.
pub fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn text_ok(s: &str, max_chars: usize, allow_empty: bool) -> bool {
    (allow_empty || !s.trim().is_empty()) && s.chars().count() <= max_chars && !s.chars().any(|c| c.is_control())
}

fn key_ok(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && s.bytes().all(|c| c.is_ascii_graphic())
}

impl CatalogItem {
    pub fn validate(&self) -> Result<()> {
        let bad = |m: &str| Err(Error::Invalid(format!("catalog item: {m}")));
        if !key_ok(&self.content_key, 128) {
            return bad("contentKey");
        }
        if let Some(h) = &self.sha256 {
            if !is_sha256_hex(h) {
                return bad("sha256");
            }
        }
        if self.size > canon::MAX_INT {
            return bad("size");
        }
        if !KINDS.contains(&self.kind.as_str()) {
            return bad("kind");
        }
        if !key_ok(&self.category_id, 64) {
            return bad("categoryId");
        }
        if !text_ok(&self.title, 300, false) {
            return bad("title");
        }
        if let Some(g) = &self.game {
            if !text_ok(&g.emulator, 64, true) || !text_ok(&g.console, 64, true) || !is_base_name(&g.file_name) {
                return bad("game");
            }
        }
        if let Some(m) = &self.media {
            if m.show.as_deref().is_some_and(|s| !text_ok(s, 300, false))
                || [m.season, m.episode].iter().flatten().any(|n| *n > 100_000)
                || m.year.is_some_and(|y| y > 10_000)
                || !is_base_name(&m.file_name)
            {
                return bad("media");
            }
        }
        Ok(())
    }
}

impl Catalog {
    fn signing_bytes(device_id: &str, generation: u64, items: &[CatalogItem]) -> Result<Vec<u8>> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Unsigned<'a> {
            schema_version: u32,
            device_id: &'a str,
            generation: u64,
            items: &'a [CatalogItem],
        }
        let mut out = CONTEXT.to_vec();
        out.extend(canon::to_vec_of(&Unsigned { schema_version: 1, device_id, generation, items })?);
        Ok(out)
    }

    /// Build and sign this device's catalog.
    pub fn sign(id: &identity::Identity, generation: u64, items: Vec<CatalogItem>) -> Result<Catalog> {
        if items.len() > MAX_ITEMS {
            return Err(Error::Limit("more than 50,000 catalog items".into()));
        }
        if generation > canon::MAX_INT {
            return Err(Error::Invalid("generation".into()));
        }
        for it in &items {
            it.validate()?;
        }
        let device_id = id.device_id();
        let sig = b64u_encode(&id.sign(&Self::signing_bytes(&device_id, generation, &items)?));
        Ok(Catalog { schema_version: 1, device_id, generation, items, sig })
    }

    /// Check shape, limits and the signature (by `device_id`).
    pub fn verify(&self) -> Result<()> {
        if self.schema_version != 1 {
            return Err(Error::Invalid("catalog schemaVersion".into()));
        }
        if !identity::is_device_id(&self.device_id) {
            return Err(Error::Invalid("catalog deviceId".into()));
        }
        if self.items.len() > MAX_ITEMS {
            return Err(Error::Limit("more than 50,000 catalog items".into()));
        }
        if self.generation > canon::MAX_INT {
            return Err(Error::Invalid("generation".into()));
        }
        for it in &self.items {
            it.validate()?;
        }
        let sig = b64u_decode(&self.sig).map_err(|_| Error::BadSignature)?;
        identity::verify(&self.device_id, &Self::signing_bytes(&self.device_id, self.generation, &self.items)?, &sig)
    }

    /// Split into wire pages (at least one page, also for an empty catalog).
    pub fn pages(&self) -> Vec<CatalogPage> {
        let total = self.items.len() as u32;
        let mk = |offset: usize, items: &[CatalogItem]| CatalogPage {
            device_id: self.device_id.clone(),
            generation: self.generation,
            total,
            offset: offset as u32,
            items: items.to_vec(),
            sig: self.sig.clone(),
        };
        if self.items.is_empty() {
            return vec![mk(0, &[])];
        }
        self.items.chunks(PAGE_ITEMS).enumerate().map(|(i, c)| mk(i * PAGE_ITEMS, c)).collect()
    }
}

/// Reassembles pages (in order) from one sender. A page that does not continue the current catalog starts over.
#[derive(Default)]
pub struct Assembler {
    cur: Option<(String, u64, u32, String, Vec<CatalogItem>)>,
}

impl Assembler {
    /// Feed one page; returns the verified catalog when the last page arrived.
    pub fn push(&mut self, p: CatalogPage) -> Result<Option<Catalog>> {
        if p.total as usize > MAX_ITEMS || p.items.len() > PAGE_ITEMS * 2 {
            self.cur = None;
            return Err(Error::Limit("catalog page".into()));
        }
        if p.offset == 0 {
            self.cur = Some((p.device_id.clone(), p.generation, p.total, p.sig.clone(), Vec::with_capacity(p.total as usize)));
        }
        let Some((dev, gen, total, sig, items)) = self.cur.as_mut() else {
            return Err(Error::Invalid("catalog page out of order".into()));
        };
        if *dev != p.device_id || *gen != p.generation || *total != p.total || *sig != p.sig || items.len() != p.offset as usize {
            self.cur = None;
            return Err(Error::Invalid("catalog page out of order".into()));
        }
        items.extend(p.items);
        if items.len() > *total as usize {
            self.cur = None;
            return Err(Error::Invalid("catalog pages exceed total".into()));
        }
        if items.len() < *total as usize {
            return Ok(None);
        }
        let (device_id, generation, _, sig, items) = self.cur.take().unwrap();
        let c = Catalog { schema_version: 1, device_id, generation, items, sig };
        c.verify()?;
        Ok(Some(c))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::Identity;

    pub fn item(n: u32) -> CatalogItem {
        CatalogItem {
            content_key: format!("ck{n}"),
            sha256: Some(crate::hex_encode(&crate::sha256(&n.to_be_bytes()))),
            size: 1000 + n as u64,
            kind: "game".into(),
            category_id: "snes".into(),
            title: format!("Game {n}"),
            game: Some(GameInfo { emulator: "retroarch".into(), console: "snes".into(), file_name: format!("game{n}.sfc") }),
            media: None,
        }
    }

    #[test]
    fn sign_verify_roundtrip_and_tamper() {
        let id = Identity::generate();
        let c = Catalog::sign(&id, 7, (0..3).map(item).collect()).unwrap();
        c.verify().unwrap();
        // JSON round trip keeps the signature valid
        let back: Catalog = serde_json::from_str(&serde_json::to_string(&c).unwrap()).unwrap();
        back.verify().unwrap();
        let mut t = c.clone();
        t.items[1].title = "Other".into();
        assert!(matches!(t.verify(), Err(Error::BadSignature)));
        let mut t = c.clone();
        t.generation = 8;
        assert!(t.verify().is_err());
        let mut t = c.clone();
        t.device_id = Identity::generate().device_id();
        assert!(t.verify().is_err());
    }

    #[test]
    fn items_are_validated() {
        let id = Identity::generate();
        let bad = [
            CatalogItem { game: Some(GameInfo { file_name: "../x.sfc".into(), ..item(1).game.unwrap() }), ..item(1) },
            CatalogItem { game: Some(GameInfo { file_name: "dir/x.sfc".into(), ..item(1).game.unwrap() }), ..item(1) },
            CatalogItem { game: Some(GameInfo { file_name: "C:x".into(), ..item(1).game.unwrap() }), ..item(1) },
            CatalogItem { sha256: Some("ABC".into()), ..item(1) },
            CatalogItem { kind: "keys".into(), ..item(1) },
            CatalogItem { title: "a\nb".into(), ..item(1) },
            CatalogItem { size: canon::MAX_INT + 1, ..item(1) },
            CatalogItem { content_key: "".into(), ..item(1) },
        ];
        for b in bad {
            assert!(Catalog::sign(&id, 1, vec![b.clone()]).is_err(), "{b:?}");
        }
        assert!(is_base_name("Super Game (USA).sfc"));
        assert!(!is_base_name(".."));
    }

    #[test]
    fn pages_reassemble_and_reject_mixing() {
        let id = Identity::generate();
        let c = Catalog::sign(&id, 3, (0..1234).map(item).collect()).unwrap();
        let pages = c.pages();
        assert_eq!(pages.len(), 7);
        for p in &pages {
            assert!(crate::wire::encode_json(p).is_ok(), "page fits one frame");
        }
        let mut a = Assembler::default();
        assert!(a.push(pages[0].clone()).unwrap().is_none());
        for p in &pages[1..6] {
            assert!(a.push(p.clone()).unwrap().is_none());
        }
        assert_eq!(a.push(pages[6].clone()).unwrap().unwrap(), c);
        // Out of order
        let mut a = Assembler::default();
        a.push(pages[0].clone()).unwrap();
        assert!(a.push(pages[2].clone()).is_err());
        // Empty catalog = one page
        let e = Catalog::sign(&id, 4, vec![]).unwrap();
        let mut a = Assembler::default();
        assert_eq!(a.push(e.pages()[0].clone()).unwrap().unwrap(), e);
        // A forged page (other items, same sig) fails verification
        let mut forged = c.pages();
        forged[1].items[0].title = "Evil".into();
        let mut a = Assembler::default();
        a.push(forged[0].clone()).unwrap();
        for p in &forged[1..6] {
            a.push(p.clone()).unwrap();
        }
        assert!(a.push(forged[6].clone()).is_err());
    }
}
