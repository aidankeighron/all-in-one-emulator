//! iroh endpoint: device id = endpoint id (same Ed25519 key). ALPNs: `emumenu/pair/1` (S5) and the S6/S7 skeleton
//! (`sync/1`, `blob/1`, `vault/1`). Every ALPN except pair refuses non-members (close code 403, no data sent); members
//! get "not yet" (501) until S6. pair/1 is served only while this device has a pairing session open.
//!
//! Relays and n0 DNS/pkarr address lookup are off (owner decision: LAN + Tailscale/manual addresses first). In test
//! LAN mode the endpoint binds 127.0.0.1 only.

use crate::app::{App, ConnCmd};
use emu_core::pair::{self, Frame};
use emu_core::{b32, wire};
use iroh::endpoint::{presets, Connection, RecvStream, SendStream, VarInt};
use iroh::{Endpoint, EndpointAddr, PublicKey, SecretKey};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

pub const ALPN_PAIR: &[u8] = pair::ALPN;
pub const ALPN_SYNC: &[u8] = b"emumenu/sync/1";
pub const ALPN_BLOB: &[u8] = b"emumenu/blob/1";
pub const ALPN_VAULT: &[u8] = b"emumenu/vault/1";

pub const CLOSE_DONE: u32 = 0;
pub const CLOSE_REFUSED: u32 = 1;
pub const CLOSE_NOT_MEMBER: u32 = 403;
pub const CLOSE_NOT_YET: u32 = 501;

pub async fn start(app: Arc<App>) -> Result<(), String> {
    let seed = {
        let st = app.lock();
        st.identity.as_ref().ok_or("locked")?.signing_seed()
    };
    let mut b = Endpoint::builder(presets::Minimal)
        .secret_key(SecretKey::from_bytes(&seed))
        .alpns(vec![ALPN_PAIR.to_vec(), ALPN_SYNC.to_vec(), ALPN_BLOB.to_vec(), ALPN_VAULT.to_vec()])
        .relay_mode(iroh::RelayMode::Disabled);
    drop(seed);
    if app.test_lan.is_some() {
        b = b.clear_ip_transports().bind_addr("127.0.0.1:0").map_err(|e| e.to_string())?;
    }
    let ep = b.bind().await.map_err(|e| e.to_string())?;
    let addrs = local_addrs(&ep, app.test_lan.is_some()).await;
    app.set_endpoint(ep.clone(), addrs);
    tokio::spawn(accept_loop(app, ep));
    Ok(())
}

/// Direct addresses to advertise ("ip:port").
async fn local_addrs(ep: &Endpoint, test: bool) -> Vec<String> {
    if test {
        return ep.bound_sockets().iter().filter(|a| a.is_ipv4()).map(|a| a.to_string()).collect();
    }
    // Interface addresses are found shortly after bind; wait up to 2 s for the first set.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        let v: Vec<String> = ep.addr().ip_addrs().map(|a| a.to_string()).collect();
        if !v.is_empty() || tokio::time::Instant::now() >= deadline {
            return v;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn accept_loop(app: Arc<App>, ep: Endpoint) {
    while let Some(incoming) = ep.accept().await {
        let app = app.clone();
        tokio::spawn(async move {
            let conn = match tokio::time::timeout(Duration::from_secs(10), incoming).await {
                Ok(Ok(c)) => c,
                _ => return,
            };
            let remote = b32::encode(conn.remote_id().as_bytes());
            match conn.alpn() {
                a if a == ALPN_PAIR => serve_pair(app, conn, remote).await,
                a if a == ALPN_SYNC || a == ALPN_BLOB || a == ALPN_VAULT => {
                    if app.is_member(&remote) {
                        conn.close(VarInt::from_u32(CLOSE_NOT_YET), b"not yet");
                    } else {
                        app.log("info", &format!("refused non-member {remote}"));
                        conn.close(VarInt::from_u32(CLOSE_NOT_MEMBER), b"not a member");
                    }
                    // Keep the handle until the close frame is out.
                    let _ = tokio::time::timeout(Duration::from_secs(2), conn.closed()).await;
                }
                _ => conn.close(VarInt::from_u32(CLOSE_NOT_MEMBER), b"unknown protocol"),
            }
        });
    }
}

async fn read_frame(recv: &mut RecvStream) -> Option<Frame> {
    let mut h = [0u8; 4];
    recv.read_exact(&mut h).await.ok()?;
    let n = wire::payload_len(h).ok()?;
    let mut buf = vec![0u8; n];
    recv.read_exact(&mut buf).await.ok()?;
    wire::decode_json::<Frame>(&buf).ok()
}

async fn writer(mut send: SendStream, mut rx: mpsc::UnboundedReceiver<ConnCmd>, conn: Connection) {
    while let Some(cmd) = rx.recv().await {
        match cmd {
            ConnCmd::Send(f) => {
                let Ok(bytes) = wire::encode_json(&f) else { break };
                if send.write_all(&bytes).await.is_err() {
                    break;
                }
            }
            ConnCmd::Close => break,
        }
    }
    let _ = send.finish();
    let _ = tokio::time::timeout(Duration::from_secs(2), send.stopped()).await;
    conn.close(VarInt::from_u32(CLOSE_DONE), b"done");
}

/// N side: a member connected on pair/1.
async fn serve_pair(app: Arc<App>, conn: Connection, remote: String) {
    let (tx, rx) = mpsc::unbounded_channel();
    let id = match app.n_connect(&remote, tx) {
        Ok(id) => id,
        Err(reason) => {
            conn.close(VarInt::from_u32(CLOSE_REFUSED), reason.as_bytes());
            let _ = tokio::time::timeout(Duration::from_secs(2), conn.closed()).await;
            return;
        }
    };
    let (send, mut recv) = match tokio::time::timeout(Duration::from_secs(10), conn.accept_bi()).await {
        Ok(Ok(s)) => s,
        _ => {
            app.n_closed(id);
            conn.close(VarInt::from_u32(CLOSE_REFUSED), b"expired");
            return;
        }
    };
    tokio::spawn(writer(send, rx, conn.clone()));
    while let Some(f) = read_frame(&mut recv).await {
        app.n_frame(id, f);
    }
    app.n_closed(id);
}

/// A side: connect to the new device and run the member session.
pub async fn member_connect(app: Arc<App>, gen: u64, n_id: String, addrs: Vec<String>) {
    let ep = app.lock().endpoint.clone();
    let Some(ep) = ep else {
        app.a_closed(gen, None);
        return;
    };
    let Ok(pk) = b32::decode_fixed::<32>(&n_id).map_err(|_| ()).and_then(|b| PublicKey::from_bytes(&b).map_err(|_| ())) else {
        app.a_closed(gen, None);
        return;
    };
    let mut addr = EndpointAddr::new(pk);
    for a in &addrs {
        if let Ok(sa) = a.parse::<SocketAddr>() {
            addr = addr.with_ip_addr(sa);
        }
    }
    let conn = match tokio::time::timeout(Duration::from_secs(10), ep.connect(addr, ALPN_PAIR)).await {
        Ok(Ok(c)) => c,
        _ => {
            app.log("info", &format!("could not reach {n_id} for pairing"));
            app.a_closed(gen, None);
            return;
        }
    };
    let (send, mut recv) = match conn.open_bi().await {
        Ok(s) => s,
        Err(_) => {
            app.a_closed(gen, refuse_reason(&conn));
            return;
        }
    };
    let (tx, rx) = mpsc::unbounded_channel();
    if !app.a_started(gen, tx) {
        conn.close(VarInt::from_u32(CLOSE_DONE), b"cancelled");
        return;
    }
    tokio::spawn(writer(send, rx, conn.clone()));
    while let Some(f) = read_frame(&mut recv).await {
        app.a_frame(gen, f);
    }
    app.a_closed(gen, refuse_reason(&conn));
}

/// The pair refuse reason when N closed the connection with CLOSE_REFUSED.
fn refuse_reason(conn: &Connection) -> Option<String> {
    match conn.close_reason()? {
        iroh::endpoint::ConnectionError::ApplicationClosed(c) if c.error_code == VarInt::from_u32(CLOSE_REFUSED) => {
            let r = String::from_utf8_lossy(&c.reason).to_string();
            ["busy", "expired", "bad-proof", "no-session", "locked-out"].contains(&r.as_str()).then_some(r)
        }
        _ => None,
    }
}
