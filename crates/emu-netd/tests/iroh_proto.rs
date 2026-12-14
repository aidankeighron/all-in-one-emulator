//! P2 step 1 prototype, kept as a test: two iroh 1.7 endpoints in one process move a 64 MiB file over loopback
//! (direct path) and then through a local test relay with IP transports removed (relay path). Never n0's relays.

use iroh::endpoint::{presets, Connection};
use iroh::{Endpoint, EndpointAddr, RelayMode, SecretKey};
use std::time::{Duration, Instant};

const ALPN: &[u8] = b"emumenu/proto/1";
const SIZE: usize = 64 << 20;

pub async fn local_relay() -> (iroh_relay::server::Server, iroh::RelayUrl, Vec<rustls_pki_types::CertificateDer<'static>>) {
    use iroh_relay::server::{CertConfig, QuicConfig, RelayConfig, RelayUrls, Server, ServerConfig, TlsConfig};
    use std::net::Ipv4Addr;
    let (certs, server_config) = iroh_relay::server::testing::self_signed_tls_certs_and_config();
    let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let tls = TlsConfig::from_https_listener(listener, CertConfig::Manual { server_config }).unwrap();
    let url = format!("https://{}", tls.https_bind_addr);
    let mut relay = RelayConfig::new((Ipv4Addr::LOCALHOST, 0));
    relay.tls = Some(tls);
    relay.relay_urls = Some(RelayUrls::new([url.parse().unwrap()]).unwrap());
    let mut config = ServerConfig::default();
    config.relay = Some(relay);
    config.quic = Some(QuicConfig::new((Ipv4Addr::LOCALHOST, 0)));
    let server = Server::spawn(config).await.unwrap();
    let url: iroh::RelayUrl = format!("https://{}", server.https_addr().unwrap()).parse().unwrap();
    (server, url, certs)
}

fn path_kind(c: &Connection) -> &'static str {
    match c.paths().iter().find(|p| p.is_selected()) {
        Some(p) if p.is_relay() => "relay",
        Some(p) if p.is_ip() => "direct",
        _ => "none",
    }
}

async fn endpoint(relay: Option<(&iroh::RelayUrl, &[rustls_pki_types::CertificateDer<'static>])>) -> Endpoint {
    let mut b = Endpoint::builder(presets::Minimal).secret_key(SecretKey::generate()).alpns(vec![ALPN.to_vec()]);
    b = match relay {
        None => b.relay_mode(RelayMode::Disabled).clear_ip_transports().bind_addr("127.0.0.1:0").unwrap(),
        Some((url, certs)) => b
            .relay_mode(RelayMode::custom([url.clone()]))
            .ca_tls_config(iroh::tls::CaTlsConfig::custom_roots(certs.iter().cloned()))
            .clear_ip_transports(),
    };
    b.bind().await.unwrap()
}

async fn exchange(a: &Endpoint, b: &Endpoint, addr: EndpointAddr) -> (Duration, &'static str) {
    let data: Vec<u8> = (0..SIZE).map(|i| (i as u32).wrapping_mul(2654435761) as u8).collect();
    let want = emu_core::sha256(&data);
    let server = {
        let b = b.clone();
        tokio::spawn(async move {
            let conn = b.accept().await.unwrap().await.unwrap();
            let (mut send, _recv) = conn.accept_bi().await.unwrap();
            send.write_all(&data).await.unwrap();
            send.finish().unwrap();
            let _ = tokio::time::timeout(Duration::from_secs(10), conn.closed()).await;
        })
    };
    let t = Instant::now();
    let conn = tokio::time::timeout(Duration::from_secs(20), a.connect(addr, ALPN)).await.expect("connect timeout").expect("connect");
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    send.write_all(b"go").await.unwrap(); // the peer only sees the stream once it carries data
    let got = recv.read_to_end(SIZE + 1).await.unwrap();
    let took = t.elapsed();
    let path = path_kind(&conn);
    conn.close(0u32.into(), b"done");
    server.abort();
    assert_eq!(got.len(), SIZE);
    assert_eq!(emu_core::sha256(&got), want, "64 MiB arrived intact");
    (took, path)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sixty_four_mib_over_loopback_and_local_relay() {
    // Loopback, relays off, dial by direct address
    let (a, b) = (endpoint(None).await, endpoint(None).await);
    let addr = EndpointAddr::new(b.id()).with_ip_addr(b.bound_sockets()[0]);
    let (took, path) = exchange(&a, &b, addr).await;
    eprintln!("loopback: 64 MiB in {took:?}, path {path}");
    assert_eq!(path, "direct");
    a.close().await;
    b.close().await;

    // Local test relay, IP transports cleared: only the relay path exists
    let (_server, url, certs) = local_relay().await;
    let (a, b) = (endpoint(Some((&url, &certs))).await, endpoint(Some((&url, &certs))).await);
    tokio::time::timeout(Duration::from_secs(10), b.online()).await.expect("b reaches the relay");
    let addr = EndpointAddr::new(b.id()).with_relay_url(url.clone());
    let (took, path) = exchange(&a, &b, addr).await;
    eprintln!("relay: 64 MiB in {took:?}, path {path}");
    assert_eq!(path, "relay");
    a.close().await;
    b.close().await;
}
