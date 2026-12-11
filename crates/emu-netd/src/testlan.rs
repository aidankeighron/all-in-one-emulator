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
            if p.file_stem().and_then(|x| x.to_str()) == Some(s.device_id.as_str()) {
                out.push(LanEntry { session: s, addrs: f.addrs });
            }
        }
    }
    out.sort_by(|a, b| a.session.name.cmp(&b.session.name));
    out
}
