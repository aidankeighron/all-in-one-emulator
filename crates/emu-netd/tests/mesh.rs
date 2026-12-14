//! S6 end-to-end tests of the emu-netd binary in test LAN mode: two paired devices sync catalogs and move a 64 MiB
//! file over loopback, then again with both restarted in relay-only mode through a local test relay (never n0's), and
//! the per-IP pair/1 limit (S5 review L7). Files are generated random bytes in temp dirs.

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_emu-netd");

fn hex32() -> String {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).unwrap();
    emu_core::hex_encode(&b)
}

struct Netd {
    child: Child,
    stdin: Option<ChildStdin>,
    port: u16,
    token: String,
    device_id: String,
}

impl Netd {
    fn spawn(cfg: &Path, lan: &Path, name: &str, env: &[(&str, String)]) -> Netd {
        let token = hex32();
        let mut cmd = Command::new(BIN);
        cmd.args(["--config-dir", cfg.to_str().unwrap(), "--name", name, "--platform", "linux"])
            .env("EMU_NETD_TEST_LAN_DIR", lan)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(std::fs::File::create(cfg.with_extension(format!("{}.log", std::process::id()))).unwrap());
        for (k, v) in env {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        writeln!(stdin, "{}", json!({ "token": token, "wrapKey": null })).unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let ready: Value = serde_json::from_str(&line).unwrap_or_else(|_| panic!("ready line: {line:?}"));
        Netd { child, stdin: Some(stdin), port: ready["port"].as_u64().unwrap() as u16, token, device_id: ready["deviceId"].as_str().unwrap().into() }
    }
    fn client(&self) -> Client {
        Client::connect(self.port, &self.token)
    }
    fn stop(mut self) {
        drop(self.stdin.take());
        let t = Instant::now();
        while self.child.try_wait().unwrap().is_none() {
            assert!(t.elapsed() < Duration::from_secs(5), "netd did not exit");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Netd {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Client {
    w: TcpStream,
    r: BufReader<TcpStream>,
    next: u64,
    events: Vec<Value>,
}

impl Client {
    fn connect(port: u16, token: &str) -> Client {
        let w = TcpStream::connect(("127.0.0.1", port)).unwrap();
        w.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        let mut r = BufReader::new(w.try_clone().unwrap());
        writeln!(w.try_clone().unwrap(), "{}", json!({ "auth": token })).unwrap();
        let mut line = String::new();
        r.read_line(&mut line).unwrap();
        assert!(line.contains("authed"));
        Client { w, r, next: 1, events: vec![] }
    }
    fn read(&mut self) -> Value {
        let mut line = String::new();
        assert!(self.r.read_line(&mut line).unwrap() > 0, "control socket closed");
        serde_json::from_str(&line).unwrap()
    }
    fn call_raw(&mut self, method: &str, params: Value) -> Value {
        let id = self.next;
        self.next += 1;
        writeln!(self.w, "{}", json!({ "id": id, "method": method, "params": params })).unwrap();
        loop {
            let v = self.read();
            if v.get("event").is_some() {
                self.events.push(v);
            } else if v["id"] == id {
                return v;
            }
        }
    }
    fn call(&mut self, method: &str, params: Value) -> Value {
        let v = self.call_raw(method, params);
        assert_eq!(v["ok"], true, "{method} failed: {v}");
        v["result"].clone()
    }
    fn wait_event(&mut self, name: &str, timeout: Duration, pred: impl Fn(&Value) -> bool) -> Value {
        let t = Instant::now();
        if let Some(i) = self.events.iter().position(|e| e["event"] == name && pred(&e["data"])) {
            return self.events.remove(i)["data"].clone();
        }
        loop {
            assert!(t.elapsed() < timeout, "timed out waiting for {name}");
            let v = self.read();
            if v["event"] == name && pred(&v["data"]) {
                return v["data"].clone();
            }
            if v["event"] == "transfer.failed" {
                panic!("transfer failed: {v}");
            }
        }
    }
    fn wait_until(&mut self, what: &str, timeout: Duration, mut f: impl FnMut(&mut Client) -> bool) {
        let t = Instant::now();
        while !f(self) {
            assert!(t.elapsed() < timeout, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// Pair `n` into `m`'s group with the QR flow (test mode exposes qrText).
fn pair(m: &mut Client, n: &mut Client) {
    let v = n.call("pair.start", json!({ "mode": "qr" }));
    m.call("pair.scan", json!({ "qrText": v["qrText"] }));
    for c in [&mut *m, &mut *n] {
        c.wait_until("sas", Duration::from_secs(15), |c| c.call("pair.status", json!({}))["phase"] == "sas");
    }
    n.call("pair.decide", json!({ "accept": true }));
    m.call("pair.decide", json!({ "accept": true }));
    for c in [&mut *m, &mut *n] {
        c.wait_until("done", Duration::from_secs(15), |c| c.call("pair.status", json!({}))["phase"] == "done");
    }
}

/// A file of `size` pseudo-random bytes (xorshift; fast, not secret) and its sha256.
fn random_file(path: &Path, size: usize) -> String {
    let mut seed = [0u8; 8];
    getrandom::fill(&mut seed).unwrap();
    let mut x = u64::from_le_bytes(seed) | 1;
    let mut data = vec![0u8; size];
    for c in data.chunks_mut(8) {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        let b = x.to_le_bytes();
        c.copy_from_slice(&b[..c.len()]);
    }
    std::fs::write(path, &data).unwrap();
    emu_core::hex_encode(&emu_core::sha256(&data))
}

fn sha_file(path: &Path) -> String {
    emu_core::hex_encode(&emu_core::sha256(&std::fs::read(path).unwrap()))
}

fn serve_item(path: &Path, sha: &str, size: usize) -> Value {
    json!({ "itemId": "item1", "contentKey": "ck-test-1", "sha256": sha, "size": size, "absPath": path.to_str().unwrap(),
            "kind": "game", "categoryId": "snes", "title": "Test Game",
            "game": { "emulator": "retroarch", "console": "snes", "fileName": "test.sfc" } })
}

/// Receiver `a` downloads `sha` (from whoever offers it) into `root/test.sfc.part` and waits for transfer.done.
fn download(a: &mut Client, root: &Path, sha: &str, size: usize, job: &str) -> PathBuf {
    let part = root.join("test.sfc.part");
    a.call("paths.set", json!({ "roots": [root.to_str().unwrap()] }));
    let t = Instant::now();
    a.call("transfer.start", json!({ "jobId": job, "sha256": sha, "size": size, "partPath": part.to_str().unwrap() }));
    a.wait_event("transfer.done", Duration::from_secs(120), |d| d["jobId"] == job);
    eprintln!("{job}: {} MiB in {:?}", size >> 20, t.elapsed());
    assert_eq!(sha_file(&part), sha, "verified file on disk");
    assert!(!root.join("test.sfc.part.json").exists(), "sidecar removed after verify");
    part
}

fn wait_catalog(a: &mut Client, sha: &str, from: &str) {
    a.wait_until("catalog entry", Duration::from_secs(30), |c| {
        let v = c.call("catalog.list", json!({}));
        v.as_array().unwrap().iter().any(|e| e["sha256"] == sha && e["sources"].as_array().unwrap().iter().any(|s| s["deviceId"] == from && s["online"] == true))
    });
}

fn peer_path(a: &mut Client, dev: &str) -> String {
    let v = a.call("peers.list", json!({}));
    v.as_array().unwrap().iter().find(|p| p["deviceId"] == dev).map(|p| p["path"].as_str().unwrap().to_string()).unwrap_or_default()
}

#[test]
fn catalog_and_64_mib_over_loopback_then_local_relay() {
    let root = tempfile::tempdir().unwrap();
    let lan = root.path().join("lan");
    std::fs::create_dir_all(&lan).unwrap();
    let (cfg_a, cfg_b) = (root.path().join("a"), root.path().join("b"));
    let a = Netd::spawn(&cfg_a, &lan, "Desk PC", &[]);
    let b = Netd::spawn(&cfg_b, &lan, "Laptop", &[]);
    let (mut ca, mut cb) = (a.client(), b.client());
    ca.call("group.create", json!({ "groupName": "My devices" }));
    pair(&mut ca, &mut cb);
    assert_eq!(ca.call("settings.get", json!({}))["relays"], "off", "relays default off (owner decision)");

    // B offers a 64 MiB file; A sees it in the merged catalog with B as an online source.
    let src_dir = root.path().join("b-roms");
    std::fs::create_dir_all(&src_dir).unwrap();
    let size = 64 << 20;
    let src = src_dir.join("test.sfc");
    let sha = random_file(&src, size);
    let r = cb.call("serve.set", json!({ "items": [serve_item(&src, &sha, size), { "itemId": "x", "sha256": "nope" }] }));
    assert_eq!(r["served"], 1);
    assert_eq!(r["skipped"].as_array().unwrap().len(), 1);
    wait_catalog(&mut ca, &sha, &b.device_id);
    assert_eq!(peer_path(&mut ca, &b.device_id), "direct");
    // Outside the registered roots: refused.
    let bad = ca.call_raw("transfer.start", json!({ "jobId": "j0", "sha256": sha, "size": size, "partPath": "/tmp/elsewhere/x.part" }));
    assert_eq!(bad["error"]["code"], "bad_path");

    // 1. Loopback, direct path.
    let dst1 = root.path().join("a-roms-1");
    std::fs::create_dir_all(&dst1).unwrap();
    download(&mut ca, &dst1, &sha, size, "loopback");

    // 2. Restart both in relay-only mode with a local test relay (IP transports removed: only the relay path exists).
    drop(ca);
    drop(cb);
    let (a_id, b_id) = (a.device_id.clone(), b.device_id.clone());
    a.stop();
    b.stop();
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    let (server, url, certs) = rt.block_on(local_relay());
    let ca_file = root.path().join("relay-ca.der");
    std::fs::write(&ca_file, certs[0].as_ref()).unwrap();
    let env = [("EMU_NETD_TEST_RELAY_URL", url.to_string()), ("EMU_NETD_TEST_RELAY_CA", ca_file.to_str().unwrap().to_string()), ("EMU_NETD_TEST_RELAY_ONLY", "1".to_string())];
    let a = Netd::spawn(&cfg_a, &lan, "Desk PC", &env);
    let b = Netd::spawn(&cfg_b, &lan, "Laptop", &env);
    assert_eq!((a.device_id.clone(), b.device_id.clone()), (a_id, b_id), "same identities after restart");
    let (mut ca, mut cb) = (a.client(), b.client());
    // B's serve list survived the restart (netd keeps it); the catalog arrives through the relay.
    assert_eq!(cb.call("serve.list", json!({}))["items"].as_array().unwrap().len(), 1);
    wait_catalog(&mut ca, &sha, &b.device_id);
    assert_eq!(peer_path(&mut ca, &b.device_id), "relay");
    let dst2 = root.path().join("a-roms-2");
    std::fs::create_dir_all(&dst2).unwrap();
    download(&mut ca, &dst2, &sha, size, "relay");
    assert_eq!(peer_path(&mut ca, &b.device_id), "relay", "still the relay path");
    drop(cb);
    a.stop();
    b.stop();
    drop(server);
}

async fn local_relay() -> (iroh_relay::server::Server, iroh::RelayUrl, Vec<rustls_pki_types::CertificateDer<'static>>) {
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

/// S5 review L7: pair/1 attempts from one IP that never bind are limited (5 per minute, then "busy" for the minute),
/// so a LAN host cannot keep reconnecting to hold the session.
#[test]
fn pair_attempts_are_limited_per_ip() {
    let root = tempfile::tempdir().unwrap();
    let lan = root.path().join("lan");
    std::fs::create_dir_all(&lan).unwrap();
    let n = Netd::spawn(&root.path().join("n"), &lan, "New TV", &[]);
    let mut cn = n.client();
    cn.call("pair.start", json!({ "mode": "qr" }));
    let v: Value = serde_json::from_slice(&std::fs::read(lan.join(format!("{}.json", n.device_id))).unwrap()).unwrap();
    let addrs: Vec<std::net::SocketAddr> = v["addrs"].as_array().unwrap().iter().map(|a| a.as_str().unwrap().parse().unwrap()).collect();
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    let target = n.device_id.clone();
    let reasons: Vec<(u64, String)> = rt.block_on(async move {
        let mut out = vec![];
        for _ in 0..7 {
            let ep = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
                .secret_key(iroh::SecretKey::generate())
                .relay_mode(iroh::RelayMode::Disabled)
                .clear_ip_transports()
                .bind_addr("127.0.0.1:0")
                .unwrap()
                .bind()
                .await
                .unwrap();
            let pk = iroh::PublicKey::from_bytes(&emu_core::b32::decode_fixed::<32>(&target).unwrap()).unwrap();
            let mut addr = iroh::EndpointAddr::new(pk);
            for a in &addrs {
                addr = addr.with_ip_addr(*a);
            }
            let conn = ep.connect(addr, b"emumenu/pair/1").await.unwrap();
            // Open a stream with junk and hang up: a pre-binding failure.
            if let Ok((mut s, _r)) = conn.open_bi().await {
                let _ = s.write_all(b"\0\0\0\x02{}").await;
            }
            let reason = tokio::time::timeout(Duration::from_secs(8), conn.closed()).await;
            out.push(match reason {
                Ok(iroh::endpoint::ConnectionError::ApplicationClosed(c)) => (c.error_code.into_inner(), String::from_utf8_lossy(&c.reason).to_string()),
                other => (u64::MAX, format!("{other:?}")),
            });
            ep.close().await;
        }
        out
    });
    // Junk is dropped without counting as a wrong code; after 5 such attempts the IP is refused at connect.
    assert!(reasons.iter().take(5).all(|(_, r)| r != "busy"), "{reasons:?}");
    assert!(reasons.iter().skip(5).all(|(c, r)| *c == 1 && r == "busy"), "{reasons:?}");
    assert_eq!(cn.call("pair.status", json!({}))["phase"], "waiting", "the session is still open for the real member");
    n.stop();
}
