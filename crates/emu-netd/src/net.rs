//! iroh endpoint: device id = endpoint id (same Ed25519 key). ALPNs: `emumenu/pair/1` (S5) and the S6/S7 skeleton
//! (`sync/1`, `blob/1`, `vault/1`). Every ALPN except pair refuses non-members (close code 403, no data sent). One exception on
//! sync/1: a device this group removed gets, after a valid hello, only the signed ops proving its removal, then 403; a
//! member of a group this device left gets only the signed leave (farewell.rs), then 403.
//! pair/1 is served only while this device has a pairing session open. S7: `vault/1` from members goes to vault.rs.
//!
//! S6: `sync/1` and `blob/1` from members go to mesh.rs / blob.rs. Relays follow the setting (`off` by default: LAN +
//! Tailscale/manual addresses; `default` = n0 relays; or own relay URLs); n0 DNS/pkarr lookup stays off; LAN lookup
//! by mDNS (`iroh-mdns-address-lookup`, service `emumenu`). The endpoint also advertises this device's Tailscale
//! addresses. In test LAN mode the endpoint binds 127.0.0.1 only (or, forced by a test, uses a local relay only).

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
    let settings = app.mesh.settings();
    let test = &app.mesh.test;
    let transport = iroh::endpoint::QuicTransportConfig::builder()
        .keep_alive_interval(Duration::from_secs(2))
        .max_idle_timeout(Some(Duration::from_secs(10).try_into().map_err(|_| "idle timeout")?))
        .build();
    let alpns = vec![ALPN_PAIR.to_vec(), ALPN_SYNC.to_vec(), ALPN_BLOB.to_vec(), ALPN_VAULT.to_vec()];
    let mk = || Endpoint::builder(presets::Minimal).secret_key(SecretKey::from_bytes(&seed)).alpns(alpns.clone()).transport_config(transport.clone());
    let mut b = mk();
    if app.test_lan.is_some() {
        // Test mode: loopback only; relays only when a test forces a local relay (never n0's).
        b = match &test.relay_url {
            Some(url) => {
                let b = b.relay_mode(iroh::RelayMode::custom([url.clone()])).ca_tls_config(iroh::tls::CaTlsConfig::custom_roots(test.relay_ca.iter().cloned()));
                if test.relay_only {
                    b.clear_ip_transports()
                } else {
                    b.clear_ip_transports().bind_addr("127.0.0.1:0").map_err(|e| e.to_string())?
                }
            }
            None => b.relay_mode(iroh::RelayMode::Disabled).clear_ip_transports().bind_addr("127.0.0.1:0").map_err(|e| e.to_string())?,
        };
        let ep = b.bind().await.map_err(|e| e.to_string())?;
        drop(seed);
        return finish_start(app, ep).await;
    }
    // Real mode: relays per settings ("off" by default), LAN lookup by mDNS (our own service name; n0 DNS/pkarr off),
    // a stable UDP port when possible.
    let real = |b: iroh::endpoint::Builder| b.relay_mode(settings.relay_mode()).address_lookup(iroh_mdns_address_lookup::MdnsAddressLookup::builder().service_name("emumenu"));
    let port = settings.port;
    let mut ep = None;
    if port != 0 {
        let tries: [&[&str]; 2] = [&["0.0.0.0", "[::]"], &["0.0.0.0"]];
        'tries: for addrs in tries {
            let mut bb = real(mk()).clear_ip_transports();
            for a in addrs {
                match bb.bind_addr(format!("{a}:{port}").as_str()) {
                    Ok(x) => bb = x,
                    Err(_) => continue 'tries,
                }
            }
            if let Ok(e) = bb.bind().await {
                ep = Some(e);
                break;
            }
        }
    }
    let ep = match ep {
        Some(e) => e,
        None => real(mk()).bind().await.map_err(|e| e.to_string())?,
    };
    drop(seed);
    if let Some(p) = ep.bound_sockets().iter().find(|a| a.is_ipv4()).map(|a| a.port()) {
        if p != port {
            let mut m = app.mesh.lock();
            m.settings.port = p;
            let _ = m.settings.save(&app.mesh.dir);
        }
    }
    finish_start(app, ep).await
}

async fn finish_start(app: Arc<App>, ep: Endpoint) -> Result<(), String> {
    let mut addrs = local_addrs(&ep, app.test_lan.is_some()).await;
    if app.test_lan.is_none() {
        let v4 = ep.bound_sockets().iter().find(|a| a.is_ipv4()).map(|a| a.port()).unwrap_or(0);
        let v6 = ep.bound_sockets().iter().find(|a| a.is_ipv6()).map(|a| a.port()).unwrap_or(v4);
        addrs.extend(crate::settings::tailscale_addrs(v4, v6));
        addrs.sort();
        addrs.dedup();
    }
    app.set_endpoint(ep.clone(), addrs);
    tokio::spawn(accept_loop(app.clone(), ep));
    crate::mesh::redial_now(&app);
    Ok(())
}

/// Rebuild the endpoint (relay setting changed). Connections drop and are dialled again.
pub async fn restart(app: Arc<App>) {
    let old = app.lock().endpoint.take();
    crate::mesh::drop_all(&app);
    if let Some(ep) = old {
        ep.close().await;
    }
    match start(app.clone()).await {
        Ok(()) => app.log("info", "network endpoint restarted with the new relay setting"),
        Err(e) => app.log("error", &format!("network endpoint failed to restart: {e}")),
    }
}

/// Direct addresses to advertise ("ip:port").
async fn local_addrs(ep: &Endpoint, test: bool) -> Vec<String> {
    if test {
        return ep.bound_sockets().iter().filter(|a| a.is_ipv4() && !a.ip().is_unspecified()).map(|a| a.to_string()).collect();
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
            let ip = match incoming.remote_addr() {
                iroh::endpoint::IncomingAddr::Ip(sa) => Some(sa.ip()),
                _ => None,
            };
            let conn = match tokio::time::timeout(Duration::from_secs(10), incoming).await {
                Ok(Ok(c)) => c,
                _ => return,
            };
            let remote = b32::encode(conn.remote_id().as_bytes());
            match conn.alpn() {
                a if a == ALPN_PAIR => serve_pair(app, conn, remote, ip).await,
                a if a == ALPN_SYNC || a == ALPN_BLOB => {
                    if app.is_member(&remote) {
                        if a == ALPN_SYNC {
                            crate::mesh::accept_sync(app, conn, remote).await;
                        } else {
                            crate::blob::serve_conn(app, conn, remote).await;
                        }
                        return;
                    }
                    if a == ALPN_SYNC {
                        // A device this group removed learns that (signed removal ops only), then is refused.
                        let proof = app.removal_proof(&remote);
                        if !proof.is_empty() {
                            crate::mesh::serve_removed(app, conn, remote, proof).await;
                            return;
                        }
                        // A member of a group this device left, not told yet: it gets the signed leave.
                        if let Some(p) = app.parting_for(&remote) {
                            crate::farewell::serve(app, conn, remote, p).await;
                            return;
                        }
                    }
                    app.log("info", &format!("refused non-member {remote}"));
                    conn.close(VarInt::from_u32(CLOSE_NOT_MEMBER), b"not a member");
                    let _ = tokio::time::timeout(Duration::from_secs(2), conn.closed()).await;
                }
                a if a == ALPN_VAULT => {
                    if app.is_member(&remote) {
                        crate::vault::serve_conn(app, conn, remote).await;
                        return;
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

/// N side: a member connected on pair/1. Attempts from one IP that end before binding are limited (S5 review L7):
/// after `PAIR_IP_FAILS` in a minute that IP is refused ("busy") for the rest of the minute, so a LAN host cannot keep
/// the session busy by reconnecting.
async fn serve_pair(app: Arc<App>, conn: Connection, remote: String, ip: Option<std::net::IpAddr>) {
    if ip.is_some_and(|ip| app.pair_ip_blocked(ip)) {
        conn.close(VarInt::from_u32(CLOSE_REFUSED), b"busy");
        let _ = tokio::time::timeout(Duration::from_secs(2), conn.closed()).await;
        return;
    }
    let failed = |app: &App| {
        if let Some(ip) = ip {
            app.pair_ip_failed(ip);
        }
    };
    let (tx, rx) = mpsc::unbounded_channel();
    let id = match app.n_connect(&remote, tx) {
        Ok(id) => id,
        Err(reason) => {
            if reason != "no-session" {
                failed(&app);
            }
            conn.close(VarInt::from_u32(CLOSE_REFUSED), reason.as_bytes());
            let _ = tokio::time::timeout(Duration::from_secs(2), conn.closed()).await;
            return;
        }
    };
    let (send, mut recv) = match tokio::time::timeout(Duration::from_secs(10), conn.accept_bi()).await {
        Ok(Ok(s)) => s,
        _ => {
            failed(&app);
            app.n_closed(id);
            conn.close(VarInt::from_u32(CLOSE_REFUSED), b"expired");
            return;
        }
    };
    tokio::spawn(writer(send, rx, conn.clone()));
    let mut bound = false;
    while let Some(f) = read_frame(&mut recv).await {
        app.n_frame(id, f);
        bound = bound || app.pair_conn_bound(id);
    }
    if !bound {
        failed(&app);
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
