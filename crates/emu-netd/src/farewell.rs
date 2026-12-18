//! Leaving a group so that the other members see it (review item 4).
//!
//! `group.leave` signs this device's own `remove`, then forgets the group at once (as before). The signed leave and its
//! causal past are kept in `<configDir>/identity/parting.json` together with the members that still have to hear it.
//! Those members keep dialling this device on `sync/1` (to them it is still a member); such a connection gets, after
//! the member's hello for that group, only `ops` frames with the leave (like `mesh::serve_removed` does for removed
//! devices), then 403. The member merges the ops, sees that this device left and stops dialling. A member counts as
//! told once the frames were sent and the stream was acknowledged; the file goes away when every member was told, or
//! when this device joins that group again (its new log already holds the leave).
//!
//! The two sync/1 frames used here are written with the same JSON shape as `mesh::SyncFrame` (`hello`, `ops`).

use crate::app::App;
use crate::net::CLOSE_NOT_MEMBER;
use crate::{files, log};
use emu_core::group::GroupOp;
use emu_core::wire;
use iroh::endpoint::{Connection, VarInt};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Parting {
    pub group_id: String,
    /// The signed leave and its causal past.
    pub ops: Vec<GroupOp>,
    /// Members that have not been told yet.
    pub tell: Vec<String>,
}

/// The first frame a member sends on sync/1 (only the field needed here; the rest of `mesh::SyncFrame::Hello` is
/// ignored).
#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Incoming {
    Hello { group_id: String },
}

#[derive(Serialize)]
#[serde(tag = "t", rename_all = "camelCase")]
enum Outgoing<'a> {
    Ops { ops: &'a [GroupOp] },
}

pub fn path(identity_dir: &Path) -> PathBuf {
    identity_dir.join("parting.json")
}

pub fn load(identity_dir: &Path) -> Option<Parting> {
    files::read_json(&path(identity_dir))
}

pub fn save(identity_dir: &Path, p: Option<&Parting>) {
    match p {
        Some(p) if !p.tell.is_empty() => {
            if let Err(e) = files::write_bytes(&path(identity_dir), &serde_json::to_vec(p).unwrap_or_default()) {
                log::line("error", &format!("cannot save the leave for the other devices: {e}"));
            }
        }
        _ => {
            let _ = std::fs::remove_file(path(identity_dir));
        }
    }
}

/// An incoming sync/1 connection from `remote`, a member of the group this device left that has not been told yet.
pub async fn serve(app: Arc<App>, conn: Connection, remote: String, p: Parting) {
    let streams = tokio::time::timeout(TIMEOUT, conn.accept_bi()).await.ok().and_then(|r| r.ok());
    if let Some((mut send_s, mut recv)) = streams {
        let hello = tokio::time::timeout(TIMEOUT, read_frame(&mut recv)).await.ok().flatten().and_then(|b| wire::decode_json::<Incoming>(&b).ok());
        if matches!(&hello, Some(Incoming::Hello { group_id }) if *group_id == p.group_id) {
            let mut sent = true;
            for chunk in p.ops.chunks(100) {
                let Ok(b) = wire::encode_json(&Outgoing::Ops { ops: chunk }) else {
                    sent = false;
                    break;
                };
                if !matches!(tokio::time::timeout(TIMEOUT, send_s.write_all(&b)).await, Ok(Ok(()))) {
                    sent = false;
                    break;
                }
            }
            let _ = send_s.finish();
            if sent && matches!(tokio::time::timeout(TIMEOUT, send_s.stopped()).await, Ok(Ok(_))) {
                app.parting_told(&remote);
                app.log("info", &format!("told {remote} that this device left the group"));
                // Let it read the ops and hang up itself.
                let _ = tokio::time::timeout(TIMEOUT, conn.closed()).await;
            }
        }
    }
    conn.close(VarInt::from_u32(CLOSE_NOT_MEMBER), b"not a member");
    let _ = tokio::time::timeout(Duration::from_secs(2), conn.closed()).await;
}

async fn read_frame(recv: &mut iroh::endpoint::RecvStream) -> Option<Vec<u8>> {
    let mut h = [0u8; 4];
    recv.read_exact(&mut h).await.ok()?;
    let n = wire::payload_len(h).ok()?;
    let mut buf = vec![0u8; n];
    recv.read_exact(&mut buf).await.ok()?;
    Some(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_match_the_sync_shape() {
        let hello = serde_json::json!({ "t": "hello", "groupId": "G", "heads": [], "gen": 0, "haveGen": 0, "vector": {}, "addrs": [] });
        let Incoming::Hello { group_id } = serde_json::from_value(hello).unwrap();
        assert_eq!(group_id, "G");
        let v = serde_json::to_value(Outgoing::Ops { ops: &[] }).unwrap();
        assert_eq!(v, serde_json::json!({ "t": "ops", "ops": [] }));
    }

    #[test]
    fn save_and_load_drop_the_file_when_everyone_was_told() {
        let d = tempfile::tempdir().unwrap();
        let p = Parting { group_id: "G".into(), ops: vec![], tell: vec!["X".into()] };
        save(d.path(), Some(&p));
        assert_eq!(load(d.path()), Some(p.clone()));
        save(d.path(), Some(&Parting { tell: vec![], ..p }));
        assert_eq!(load(d.path()), None);
    }
}
