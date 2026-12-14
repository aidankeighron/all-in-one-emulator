//! Test LAN mode (`EMU_NETD_TEST_LAN_DIR`): instead of mDNS, every netd writes `<dir>/<deviceId>.json` with its
//! addresses and, while a code session is open, the session advert. Same fields as the mDNS advert; never the code.

use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub session_id: String,
    pub device_id: String,
    pub name: String,
    pub platform: String,
    pub kind: String,
}

impl Session {
    /// A LAN advert is attacker-controlled (any device on the network can send mDNS): accept only well-formed ones, so
    /// the "Enter a code" list cannot show spoofed names (bidi tricks, 1000-char names) or junk ids.
    pub fn is_valid(&self) -> bool {
        emu_core::identity::is_device_id(&self.device_id)
            && self.session_id.len() == 16
            && emu_core::b32::decode_fixed::<10>(&self.session_id).is_ok()
            && emu_core::identity::valid_name(&self.name)
            && emu_core::identity::PLATFORMS.contains(&self.platform.as_str())
            && emu_core::identity::KINDS.contains(&self.kind.as_str())
    }
}

/// At most this many LAN pairing sessions are kept/listed (a flood of fake adverts cannot grow memory or the UI list).
pub const MAX_LAN_SESSIONS: usize = 32;

#[derive(Clone, Debug)]
pub struct LanEntry {
    pub session: Session,
    pub addrs: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct File {
    addrs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session: Option<Session>,
}

pub fn write(dir: &Path, device_id: &str, addrs: &[String], session: Option<&Session>) {
    if device_id.is_empty() {
        return;
    }
    let _ = std::fs::create_dir_all(dir);
    let body = serde_json::to_vec(&File { addrs: addrs.to_vec(), session: session.cloned() }).unwrap_or_default();
    let tmp = dir.join(format!(".{device_id}.tmp"));
    if std::fs::write(&tmp, body).is_ok() {
        let _ = std::fs::rename(&tmp, dir.join(format!("{device_id}.json")));
    }
}

/// Addresses another netd wrote for itself (test LAN mode stands in for mDNS address lookup).
pub fn read_addrs(dir: &Path, device_id: &str) -> Vec<String> {
    if !emu_core::identity::is_device_id(device_id) {
        return vec![];
    }
    std::fs::read(dir.join(format!("{device_id}.json"))).ok().and_then(|raw| serde_json::from_slice::<File>(&raw).ok()).map(|f| f.addrs).unwrap_or_default()
}

pub fn read_all(dir: &Path) -> Vec<LanEntry> {
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    let mut out = vec![];
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = std::fs::read(&p) else { continue };
        let Ok(f) = serde_json::from_slice::<File>(&raw) else { continue };
        if let Some(s) = f.session {
            if p.file_stem().and_then(|x| x.to_str()) == Some(s.device_id.as_str()) && s.is_valid() {
                out.push(LanEntry { session: s, addrs: f.addrs });
            }
        }
    }
    out.sort_by(|a, b| a.session.name.cmp(&b.session.name));
    out.truncate(MAX_LAN_SESSIONS);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn good() -> Session {
        Session {
            session_id: emu_core::b32::encode(&[7u8; 10]),
            device_id: emu_core::identity::Identity::generate().device_id(),
            name: "Laptop".into(),
            platform: "linux".into(),
            kind: "desktop".into(),
        }
    }

    #[test]
    fn lan_adverts_are_validated_and_capped() {
        assert!(good().is_valid());
        let bad = [
            Session { name: "Living room\u{202E}CP".into(), ..good() },
            Session { name: "x".repeat(200), ..good() },
            Session { session_id: "".into(), ..good() },
            Session { session_id: "not-base32-!!!!!".into(), ..good() },
            Session { device_id: "abc".into(), ..good() },
            Session { platform: "beos".into(), ..good() },
            Session { kind: "toaster".into(), ..good() },
        ];
        for s in &bad {
            assert!(!s.is_valid(), "{s:?}");
        }
        let t = tempfile::tempdir().unwrap();
        for s in bad.iter().cloned().chain((0..40).map(|_| good())) {
            write(t.path(), &s.device_id.clone(), &["127.0.0.1:1".into()], Some(&s));
        }
        let all = read_all(t.path());
        assert_eq!(all.len(), MAX_LAN_SESSIONS);
        assert!(all.iter().all(|e| e.session.is_valid()));
    }
}
