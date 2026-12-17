//! End-to-end tests of the emu-netd binary in test LAN mode: handshake, control socket and token, QR and code
//! pairing between three processes, wrong-code limits, removal, ALPN gating of non-members, locked secrets, logs.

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
    locked: bool,
    stderr: PathBuf,
    cfg: PathBuf,
}

impl Netd {
    fn spawn(cfg: &Path, lan: &Path, name: &str, wrap: Option<&str>) -> Netd {
        let token = hex32();
        let stderr = cfg.with_extension("stderr.log");
        let mut child = Command::new(BIN)
            .args(["--config-dir", cfg.to_str().unwrap(), "--name", name, "--platform", "linux"])
            .env("EMU_NETD_TEST_LAN_DIR", lan)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(std::fs::File::create(&stderr).unwrap())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let hs = match wrap {
            Some(k) => json!({ "token": token, "wrapKey": k }),
            None => json!({ "token": token, "wrapKey": null }),
        };
        writeln!(stdin, "{hs}").unwrap();
        let mut out = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        out.read_line(&mut line).unwrap();
        let ready: Value = serde_json::from_str(&line).unwrap_or_else(|_| panic!("ready line: {line:?}"));
        assert_eq!(ready["event"], "ready");
        Netd {
            child,
            stdin: Some(stdin),
            port: ready["port"].as_u64().unwrap() as u16,
            token,
            device_id: ready["deviceId"].as_str().unwrap().to_string(),
            locked: ready["locked"].as_bool().unwrap(),
            stderr,
            cfg: cfg.to_path_buf(),
        }
    }

    fn client(&self) -> Client {
        Client::connect(self.port, &self.token).expect("auth")
    }

    /// Close stdin; netd must exit within 2 s.
    fn stop(mut self) -> Duration {
        let t = Instant::now();
        drop(self.stdin.take());
        loop {
            if self.child.try_wait().unwrap().is_some() {
                return t.elapsed();
            }
            if t.elapsed() > Duration::from_secs(5) {
                let _ = self.child.kill();
                panic!("netd did not exit after stdin EOF");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn stderr_text(&self) -> String {
        std::fs::read_to_string(&self.stderr).unwrap_or_default()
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
    /// Connect and authenticate; None if netd closed the connection instead of answering `authed`.
    fn connect(port: u16, token: &str) -> Option<Client> {
        let w = TcpStream::connect(("127.0.0.1", port)).unwrap();
        w.set_read_timeout(Some(Duration::from_secs(15))).unwrap();
        let mut r = BufReader::new(w.try_clone().unwrap());
        let mut w2 = w.try_clone().unwrap();
        writeln!(w2, "{}", json!({ "auth": token })).ok()?;
        let mut line = String::new();
        if r.read_line(&mut line).ok()? == 0 {
            return None;
        }
        let v: Value = serde_json::from_str(&line).ok()?;
        (v["event"] == "authed").then_some(Client { w, r, next: 1, events: vec![] })
    }

    fn call_raw(&mut self, method: &str, params: Value) -> Value {
        let id = self.next;
        self.next += 1;
        writeln!(self.w, "{}", json!({ "id": id, "method": method, "params": params })).unwrap();
        loop {
            let mut line = String::new();
            assert!(self.r.read_line(&mut line).unwrap() > 0, "control socket closed");
            let v: Value = serde_json::from_str(&line).unwrap();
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

    /// Wait until an event named `name` matching `pred` has arrived (events and responses may interleave).
    fn wait_event(&mut self, name: &str, pred: impl Fn(&Value) -> bool) {
        let t = Instant::now();
        while !self.events.iter().any(|e| e["event"] == name && pred(&e["data"])) {
            assert!(t.elapsed() < Duration::from_secs(10), "no {name} event");
            self.call("pair.status", json!({}));
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn wait_phase(&mut self, phases: &[&str]) -> Value {
        let t = Instant::now();
        loop {
            let v = self.call("pair.status", json!({}));
            if phases.contains(&v["phase"].as_str().unwrap_or("")) {
                return v;
            }
            assert!(t.elapsed() < Duration::from_secs(15), "timed out waiting for {phases:?}, last {v}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

fn tmp() -> tempfile::TempDir {
    tempfile::tempdir().unwrap()
}

/// Secret key of a test device, read from its plain (unwrapped) secrets file.
fn secret_of(cfg: &Path) -> iroh::SecretKey {
    let raw: Value = serde_json::from_slice(&std::fs::read(cfg.join("identity/device.json")).unwrap()).unwrap();
    let secrets: Value = serde_json::from_slice(&emu_core::b64u_decode(raw["secrets"].as_str().unwrap()).unwrap()).unwrap();
    let seed: [u8; 32] = emu_core::b64u_decode(secrets["sign"].as_str().unwrap()).unwrap().try_into().unwrap();
    iroh::SecretKey::from_bytes(&seed)
}

fn lan_addrs(lan: &Path, id: &str) -> Vec<std::net::SocketAddr> {
    let v: Value = serde_json::from_slice(&std::fs::read(lan.join(format!("{id}.json"))).unwrap()).unwrap();
    v["addrs"].as_array().unwrap().iter().map(|a| a.as_str().unwrap().parse().unwrap()).collect()
}

/// Connect to `target` with `alpn` using `key` and report how the connection ended: ("closed", code, reason).
fn probe(key: iroh::SecretKey, target: &str, addrs: Vec<std::net::SocketAddr>, alpn: &[u8]) -> (u64, String) {
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    rt.block_on(async move {
        let ep = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .secret_key(key)
            .relay_mode(iroh::RelayMode::Disabled)
            .clear_ip_transports()
            .bind_addr("127.0.0.1:0")
            .unwrap()
            .bind()
            .await
            .unwrap();
        let pk = iroh::PublicKey::from_bytes(&emu_core::b32::decode_fixed::<32>(target).unwrap()).unwrap();
        let mut addr = iroh::EndpointAddr::new(pk);
        for a in addrs {
            addr = addr.with_ip_addr(a);
        }
        let conn = tokio::time::timeout(Duration::from_secs(10), ep.connect(addr, alpn)).await.unwrap().unwrap();
        // Try to talk; the server should close without sending anything.
        if let Ok((mut s, mut r)) = conn.open_bi().await {
            let _ = s.write_all(b"\0\0\0\x02{}").await;
            let mut buf = [0u8; 1];
            let got = tokio::time::timeout(Duration::from_secs(5), r.read(&mut buf)).await;
            if let Ok(Ok(Some(n))) = got {
                assert_eq!(n, 0, "non-member must receive no data");
            }
        }
        let reason = tokio::time::timeout(Duration::from_secs(5), conn.closed()).await.unwrap();
        let out = match reason {
            iroh::endpoint::ConnectionError::ApplicationClosed(c) => (c.error_code.into_inner(), String::from_utf8_lossy(&c.reason).to_string()),
            other => (u64::MAX, format!("{other:?}")),
        };
        ep.close().await;
        out
    })
}

#[test]
fn pairing_qr_and_code_remove_and_gating() {
    let root = tmp();
    let lan = root.path().join("lan");
    std::fs::create_dir_all(&lan).unwrap();
    let d1 = Netd::spawn(&root.path().join("d1"), &lan, "Desk PC", None);
    let d2 = Netd::spawn(&root.path().join("d2"), &lan, "Living room PC", None);
    let d3 = Netd::spawn(&root.path().join("d3"), &lan, "Laptop", None);
    let (mut c1, mut c2, mut c3) = (d1.client(), d2.client(), d3.client());
    let mut secrets_seen: Vec<String> = vec![d1.token.clone(), d2.token.clone(), d3.token.clone()];

    // Device 1 starts My devices.
    let st = c1.call("group.create", json!({ "groupName": "My devices" }));
    assert_eq!(st["members"].as_array().unwrap().len(), 1);
    assert_eq!(c1.call_raw("group.create", json!({}))["error"]["code"], "already_in_group");
    assert_eq!(c1.call_raw("pair.start", json!({ "mode": "qr" }))["error"]["code"], "already_in_group");

    // Flow A: device 2 shows a QR, device 1 "scans" it (text read from status in test mode).
    let v = c2.call("pair.start", json!({ "mode": "qr" }));
    assert_eq!(v["phase"], "waiting");
    assert!(v["qrSvg"].as_str().unwrap().contains("<svg"));
    let qr = v["qrText"].as_str().unwrap().to_string();
    assert!(qr.starts_with("emumenu:pair?v=1&g=0&id="));
    assert_eq!(v["label"].as_str().unwrap().split(' ').count(), 2);
    secrets_seen.push(qr.split("&s=").nth(1).unwrap().split('&').next().unwrap().to_string());
    assert_eq!(c3.call_raw("pair.scan", json!({ "qrText": qr }))["error"]["code"], "not_in_group");
    c1.call("pair.scan", json!({ "qrText": qr }));
    let a = c1.wait_phase(&["sas"]);
    let n = c2.wait_phase(&["sas"]);
    assert_eq!(a["sas"], n["sas"]);
    assert_eq!(n["peer"]["name"], "Desk PC");
    assert_eq!(n["peer"]["groupName"], "My devices");
    assert_eq!(a["peer"]["name"], "Living room PC");
    secrets_seen.push(a["sas"].as_str().unwrap().to_string());
    c2.call("pair.decide", json!({ "accept": true }));
    c1.call("pair.decide", json!({ "accept": true }));
    c1.wait_phase(&["done"]);
    c2.wait_phase(&["done"]);
    let s1 = c1.call("group.state", json!({}));
    let s2 = c2.call("group.state", json!({}));
    assert_eq!(s1["members"].as_array().unwrap().len(), 2);
    assert_eq!(s2["members"].as_array().unwrap().len(), 2);
    assert_eq!(s1["groupId"], s2["groupId"]);
    let d2id = d2.device_id.clone();
    c1.wait_event("group.added", |d| d["device"]["deviceId"] == d2id.as_str());
    c2.wait_event("group.changed", |d| d["members"].as_array().is_some_and(|m| m.len() == 2));
    // The QR cannot be used again.
    let again = c1.call_raw("pair.scan", json!({ "qrText": qr }));
    if again["ok"] == true {
        assert_eq!(c1.wait_phase(&["failed"])["phase"], "failed");
    }

    // Flow B: device 3 shows a code; device 1 picks it from the LAN list.
    let v3 = c3.call("pair.start", json!({ "mode": "code" }));
    let code = v3["code"].as_str().unwrap().to_string();
    assert_eq!(code.len(), 8);
    assert_eq!(v3["attemptsLeft"], 3);
    secrets_seen.push(code.clone());
    let list = c1.call("pair.lanSessions", json!({}));
    let sess = list.as_array().unwrap().iter().find(|s| s["deviceId"] == d3.device_id.as_str()).expect("device 3 on the LAN list").clone();
    assert_eq!(sess["name"], "Laptop");
    assert!(!std::fs::read_to_string(lan.join(format!("{}.json", d3.device_id))).unwrap().contains(&code), "code never advertised");
    let wrong = if code == "00000000" { "11111111" } else { "00000000" };
    for left in [2, 1] {
        c1.call("pair.enterCode", json!({ "sessionId": sess["sessionId"], "code": wrong }));
        let f = c1.wait_phase(&["failed"]);
        assert_eq!(f["message"], "Wrong code.");
        let t = Instant::now();
        while c3.call("pair.status", json!({}))["attemptsLeft"] != left {
            assert!(t.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    c1.call("pair.enterCode", json!({ "sessionId": sess["sessionId"], "code": wrong }));
    c1.wait_phase(&["failed"]);
    let t = Instant::now();
    let v3 = loop {
        let v = c3.call("pair.status", json!({}));
        if v["code"] != code.as_str() {
            break v;
        }
        assert!(t.elapsed() < Duration::from_secs(10), "no new code");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(v3["attemptsLeft"], 3, "attempts reset with the new code");
    assert_eq!(v3["phase"], "waiting");
    let code2 = v3["code"].as_str().unwrap().to_string();
    secrets_seen.push(code2.clone());
    c1.call("pair.enterCode", json!({ "sessionId": sess["sessionId"], "code": code2 }));
    let a = c1.wait_phase(&["sas"]);
    let n = c3.wait_phase(&["sas"]);
    assert_eq!(a["sas"], n["sas"]);
    secrets_seen.push(a["sas"].as_str().unwrap().to_string());
    c1.call("pair.decide", json!({ "accept": true }));
    c3.call("pair.decide", json!({ "accept": true }));
    c1.wait_phase(&["done"]);
    c3.wait_phase(&["done"]);
    assert_eq!(c1.call("group.state", json!({}))["members"].as_array().unwrap().len(), 3);
    assert_eq!(c3.call("group.state", json!({}))["members"].as_array().unwrap().len(), 3);
    let added = c1.call("group.addedBy", json!({ "deviceId": d1.device_id }));
    assert_eq!(added.as_array().unwrap().len(), 2);

    // Gating before removal: device 2 (member) gets "not yet" on sync/1; a stranger gets 403.
    let d1_addrs = lan_addrs(&lan, &d1.device_id);
    let (code_m, _) = probe(secret_of(&d2.cfg), &d1.device_id, d1_addrs.clone(), b"emumenu/sync/1");
    assert_eq!(code_m, 501);
    let (code_s, reason) = probe(iroh::SecretKey::generate(), &d1.device_id, d1_addrs.clone(), b"emumenu/sync/1");
    assert_eq!((code_s, reason.as_str()), (403, "not a member"));
    let (code_v, _) = probe(iroh::SecretKey::generate(), &d1.device_id, d1_addrs.clone(), b"emumenu/vault/1");
    assert_eq!(code_v, 403);
    // pair/1 without an open session on device 1: refused.
    let (code_p, reason_p) = probe(iroh::SecretKey::generate(), &d1.device_id, d1_addrs.clone(), b"emumenu/pair/1");
    assert_eq!((code_p, reason_p.as_str()), (1, "no-session"));

    // Device 1 removes device 2: device 2 is refused on sync/1 from then on.
    let st = c1.call("group.remove", json!({ "deviceId": d2.device_id }));
    assert!(st["removed"].as_array().unwrap().iter().any(|r| r == d2.device_id.as_str()));
    assert_eq!(st["members"].as_array().unwrap().len(), 2);
    c1.wait_event("group.removed", |d| d["deviceId"] == d2id.as_str() && d["me"] == false);
    let (code_r, _) = probe(secret_of(&d2.cfg), &d1.device_id, d1_addrs.clone(), b"emumenu/sync/1");
    assert_eq!(code_r, 403);
    let (code_3, _) = probe(secret_of(&d3.cfg), &d1.device_id, d1_addrs, b"emumenu/sync/1");
    assert_eq!(code_3, 501);

    // Logs never contain tokens, QR secrets, codes or SAS.
    for d in [&d1, &d2, &d3] {
        let log = d.stderr_text();
        for s in &secrets_seen {
            assert!(!log.contains(s.as_str()), "log contains a secret");
        }
    }
    let modes = std::fs::metadata(d1.cfg.join("identity/device.json")).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(modes.permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::metadata(d1.cfg.join("identity")).unwrap().permissions().mode() & 0o777, 0o700);
    }
    let _ = modes;
    for d in [d1, d2, d3] {
        assert!(d.stop() < Duration::from_secs(2));
    }
}

/// Speak sync/1 as `key` with a proper hello for `group_id`; return the frame types received and the close code.
fn sync_hello_probe(key: iroh::SecretKey, target: &str, addrs: Vec<std::net::SocketAddr>, group_id: &str) -> (Vec<String>, u64) {
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    rt.block_on(async move {
        let ep = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .secret_key(key)
            .relay_mode(iroh::RelayMode::Disabled)
            .clear_ip_transports()
            .bind_addr("127.0.0.1:0")
            .unwrap()
            .bind()
            .await
            .unwrap();
        let pk = iroh::PublicKey::from_bytes(&emu_core::b32::decode_fixed::<32>(target).unwrap()).unwrap();
        let mut addr = iroh::EndpointAddr::new(pk);
        for a in addrs {
            addr = addr.with_ip_addr(a);
        }
        let conn = tokio::time::timeout(Duration::from_secs(10), ep.connect(addr, b"emumenu/sync/1")).await.unwrap().unwrap();
        let mut types = vec![];
        if let Ok((mut s, mut r)) = conn.open_bi().await {
            let hello = json!({ "t": "hello", "groupId": group_id, "heads": [], "gen": 0, "haveGen": 0, "vector": {}, "addrs": [] });
            s.write_all(&emu_core::wire::encode_json(&hello).unwrap()).await.unwrap();
            loop {
                let mut h = [0u8; 4];
                match tokio::time::timeout(Duration::from_secs(10), r.read_exact(&mut h)).await {
                    Ok(Ok(())) => {}
                    _ => break,
                }
                let mut buf = vec![0u8; emu_core::wire::payload_len(h).unwrap()];
                r.read_exact(&mut buf).await.unwrap();
                let v: Value = serde_json::from_slice(&buf).unwrap();
                types.push(v["t"].as_str().unwrap_or("?").to_string());
            }
        }
        let reason = tokio::time::timeout(Duration::from_secs(10), conn.closed()).await.unwrap();
        let code = match reason {
            iroh::endpoint::ConnectionError::ApplicationClosed(c) => c.error_code.into_inner(),
            _ => u64::MAX,
        };
        ep.close().await;
        (types, code)
    })
}

#[test]
fn removed_device_learns_it_was_removed_and_gets_nothing_else() {
    let root = tmp();
    let lan = root.path().join("lan");
    std::fs::create_dir_all(&lan).unwrap();
    let d1 = Netd::spawn(&root.path().join("d1"), &lan, "Desk PC", None);
    let d2 = Netd::spawn(&root.path().join("d2"), &lan, "Laptop", None);
    let (mut c1, mut c2) = (d1.client(), d2.client());
    let gid = c1.call("group.create", json!({}))["groupId"].as_str().unwrap().to_string();
    let qr = c2.call("pair.start", json!({ "mode": "qr" }))["qrText"].as_str().unwrap().to_string();
    c1.call("pair.scan", json!({ "qrText": qr }));
    c1.wait_phase(&["sas"]);
    c2.wait_phase(&["sas"]);
    c2.call("pair.decide", json!({ "accept": true }));
    c1.call("pair.decide", json!({ "accept": true }));
    c1.wait_phase(&["done"]);
    c2.wait_phase(&["done"]);

    // Device 1 offers a file; device 2 sees it while it is a member.
    let file = root.path().join("game.sfc");
    let data = b"not really a game, but bytes all the same".repeat(100);
    std::fs::write(&file, &data).unwrap();
    let sha = emu_core::hex_encode(&emu_core::sha256(&data));
    c1.call("serve.set", json!({ "items": [{ "itemId": "item1", "contentKey": "ck-test-1", "sha256": sha, "size": data.len(), "absPath": file.to_str().unwrap(),
        "kind": "game", "categoryId": "snes", "title": "Test Game", "game": { "emulator": "retroarch", "console": "snes", "fileName": "game.sfc" } }] }));
    let has_item = |c: &mut Client| c.call("catalog.list", json!({})).as_array().unwrap().iter().any(|e| e["sha256"] == sha.as_str());
    let t = Instant::now();
    while !has_item(&mut c2) {
        assert!(t.elapsed() < Duration::from_secs(30), "member never saw the catalog");
        std::thread::sleep(Duration::from_millis(100));
    }

    // Device 1 removes device 2: device 2 is told (me: true) within 10 s and knows it is no longer a member.
    let d2id = d2.device_id.clone();
    c1.call("group.remove", json!({ "deviceId": d2id }));
    c2.wait_event("group.removed", |d| d["deviceId"] == d2id.as_str() && d["me"] == true);
    let st = c2.call("group.state", json!({}));
    assert!(!st["members"].as_array().unwrap().iter().any(|m| m["deviceId"] == d2id.as_str()));
    assert!(st["removed"].as_array().unwrap().iter().any(|r| r == d2id.as_str()));
    // It cannot write to the group any more.
    assert!(c2.call_raw("group.remove", json!({ "deviceId": d1.device_id }))["ok"] != true);
    assert_eq!(c1.call("group.state", json!({}))["members"].as_array().unwrap().len(), 1);

    // ... and gets nothing else: its copy of the catalog is dropped, blob/1 and vault/1 refuse it, and sync/1 with a
    // proper hello yields only the removal ops (no hello, catalog, state or addresses) before 403.
    let t = Instant::now();
    while has_item(&mut c2) {
        assert!(t.elapsed() < Duration::from_secs(10), "removed device kept the catalog");
        std::thread::sleep(Duration::from_millis(100));
    }
    let d1_addrs = lan_addrs(&lan, &d1.device_id);
    assert_eq!(probe(secret_of(&d2.cfg), &d1.device_id, d1_addrs.clone(), b"emumenu/blob/1").0, 403);
    assert_eq!(probe(secret_of(&d2.cfg), &d1.device_id, d1_addrs.clone(), b"emumenu/vault/1").0, 403);
    assert_eq!(probe(secret_of(&d2.cfg), &d1.device_id, d1_addrs.clone(), b"emumenu/sync/1").0, 403);
    let (types, code) = sync_hello_probe(secret_of(&d2.cfg), &d1.device_id, d1_addrs.clone(), &gid);
    assert!(!types.is_empty() && types.iter().all(|t| t == "ops"), "only ops frames: {types:?}");
    assert_eq!(code, 403);
    // A stranger with a hello for the group gets nothing at all.
    let (types, code) = sync_hello_probe(iroh::SecretKey::generate(), &d1.device_id, d1_addrs, &gid);
    assert!(types.is_empty());
    assert_eq!(code, 403);
}

#[test]
fn cancel_on_new_device_ends_member_session() {
    let root = tmp();
    let lan = root.path().join("lan");
    let d1 = Netd::spawn(&root.path().join("d1"), &lan, "A", None);
    let d2 = Netd::spawn(&root.path().join("d2"), &lan, "N", None);
    let (mut c1, mut c2) = (d1.client(), d2.client());
    c1.call("group.create", json!({}));
    let qr = c2.call("pair.start", json!({ "mode": "qr" }))["qrText"].as_str().unwrap().to_string();
    c1.call("pair.scan", json!({ "qrText": qr }));
    c1.wait_phase(&["sas"]);
    c2.wait_phase(&["sas"]);
    c2.call("pair.cancel", json!({}));
    assert_eq!(c1.wait_phase(&["cancelled"])["phase"], "cancelled");
    assert_eq!(c2.call("pair.status", json!({}))["phase"], "idle");
    assert_eq!(c1.call("group.state", json!({}))["members"].as_array().unwrap().len(), 1);
}

#[test]
fn wrong_token_closed_and_repeated_failures_block() {
    let root = tmp();
    let d = Netd::spawn(&root.path().join("d"), &root.path().join("lan"), "X", None);
    assert!(Client::connect(d.port, &hex32()).is_none());
    assert!(Client::connect(d.port, "short").is_none());
    let mut c = d.client();
    assert_eq!(c.call_raw("nope", json!({}))["error"]["code"], "unknown_method");
    assert!(Client::connect(d.port, &hex32()).is_none());
    // Third failure within 10 s: even the right token is refused for a while.
    assert!(Client::connect(d.port, &d.token).is_none());
    // The existing authenticated connection keeps working.
    assert_eq!(c.call("identity.get", json!({}))["deviceId"], d.device_id.as_str());
}

#[test]
fn control_port_is_loopback_only() {
    let root = tmp();
    let d = Netd::spawn(&root.path().join("d"), &root.path().join("lan"), "X", None);
    #[cfg(target_os = "linux")]
    {
        let tcp = std::fs::read_to_string("/proc/net/tcp").unwrap();
        let hexport = format!("{:04X}", d.port);
        let listeners: Vec<&str> = tcp.lines().skip(1).filter(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            f[1].ends_with(&format!(":{hexport}")) && f[3] == "0A"
        }).collect();
        assert_eq!(listeners.len(), 1);
        assert!(listeners[0].split_whitespace().nth(1).unwrap().starts_with("0100007F:"), "bound to 127.0.0.1");
        if let Ok(tcp6) = std::fs::read_to_string("/proc/net/tcp6") {
            assert!(!tcp6.lines().any(|l| l.contains(&format!(":{hexport} ")) && l.contains(" 0A ")));
        }
    }
    let _ = d;
}

#[test]
fn wrapped_secrets_without_key_are_locked() {
    let root = tmp();
    let lan = root.path().join("lan");
    let cfg = root.path().join("d");
    let key = hex32();
    let d = Netd::spawn(&cfg, &lan, "X", Some(&key));
    assert!(!d.locked);
    let id = d.device_id.clone();
    let mut c = d.client();
    let info = c.call("identity.get", json!({}));
    assert_eq!(info["wrapped"], true);
    assert_eq!(info["keyFileMode"], "0600");
    let raw = std::fs::read_to_string(cfg.join("identity/device.json")).unwrap();
    assert!(!raw.contains("\"secrets\""));
    drop(c);
    d.stop();

    for wrap in [None, Some(hex32())] {
        let d = Netd::spawn(&cfg, &lan, "X", wrap.as_deref());
        assert!(d.locked);
        assert_eq!(d.device_id, id, "never a new identity");
        let mut c = d.client();
        assert_eq!(c.call("identity.get", json!({}))["locked"], true);
        assert_eq!(c.call_raw("group.create", json!({}))["error"]["code"], "locked");
        assert_eq!(c.call_raw("pair.start", json!({ "mode": "qr" }))["error"]["code"], "locked");
        drop(c);
        d.stop();
    }
    assert_eq!(std::fs::read_to_string(cfg.join("identity/device.json")).unwrap(), raw, "file untouched");
    let d = Netd::spawn(&cfg, &lan, "X", Some(&key));
    assert!(!d.locked);
    assert_eq!(d.device_id, id);
    let log = d.stderr_text();
    assert!(!log.contains(&key) && !log.contains(&d.token));
}

#[test]
fn group_survives_restart() {
    let root = tmp();
    let lan = root.path().join("lan");
    let cfg = root.path().join("d");
    let d = Netd::spawn(&cfg, &lan, "X", None);
    let mut c = d.client();
    let gid = c.call("group.create", json!({ "groupName": "Home" }))["groupId"].clone();
    c.call("identity.setProfile", json!({ "name": "Den PC" }));
    drop(c);
    d.stop();
    let d = Netd::spawn(&cfg, &lan, "ignored", None);
    let mut c = d.client();
    let st = c.call("group.state", json!({}));
    assert_eq!(st["groupId"], gid);
    assert_eq!(st["groupName"], "Home");
    assert_eq!(st["members"][0]["name"], "Den PC");
    c.call("group.leave", json!({}));
    assert_eq!(c.call("group.state", json!({}))["inGroup"], false);
}

fn pair_qr(ca: &mut Client, cn: &mut Client) {
    let qr = cn.call("pair.start", json!({ "mode": "qr" }))["qrText"].as_str().unwrap().to_string();
    ca.call("pair.scan", json!({ "qrText": qr }));
    ca.wait_phase(&["sas"]);
    cn.wait_phase(&["sas"]);
    cn.call("pair.decide", json!({ "accept": true }));
    ca.call("pair.decide", json!({ "accept": true }));
    ca.wait_phase(&["done"]);
    cn.wait_phase(&["done"]);
}

fn wait_members(c: &mut Client, n: usize, secs: u64) -> Value {
    let t = Instant::now();
    loop {
        let st = c.call("group.state", json!({}));
        if st["members"].as_array().map(|m| m.len()) == Some(n) {
            return st;
        }
        assert!(t.elapsed() < Duration::from_secs(secs), "never {n} members: {st}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn leaving_is_seen_by_the_others_and_the_device_can_pair_again() {
    let root = tmp();
    let lan = root.path().join("lan");
    std::fs::create_dir_all(&lan).unwrap();
    let d1 = Netd::spawn(&root.path().join("d1"), &lan, "Desk PC", None);
    let d2cfg = root.path().join("d2");
    let d2 = Netd::spawn(&d2cfg, &lan, "Laptop", None);
    let (mut c1, mut c2) = (d1.client(), d2.client());
    c1.call("group.create", json!({}));
    pair_qr(&mut c1, &mut c2);
    let d2id = d2.device_id.clone();

    // Device 2 leaves: device 1 hears it (signed leave, sent when it dials device 2) and drops it.
    c2.call("group.leave", json!({}));
    assert_eq!(c2.call("group.state", json!({}))["inGroup"], false);
    let st = wait_members(&mut c1, 1, 30);
    assert!(st["removed"].as_array().unwrap().iter().any(|r| r == d2id.as_str()));
    c1.wait_event("group.removed", |d| d["deviceId"] == d2id.as_str() && d["me"] == false);
    let t = Instant::now();
    while d2cfg.join("identity/parting.json").exists() {
        assert!(t.elapsed() < Duration::from_secs(10), "parting.json kept after everyone was told");
        std::thread::sleep(Duration::from_millis(100));
    }

    // It pairs again (used to fail with "already a member").
    pair_qr(&mut c1, &mut c2);
    wait_members(&mut c1, 2, 10);
    wait_members(&mut c2, 2, 10);

    // It leaves again while device 1 is off; the leave is kept on disk and delivered after both restart.
    let d1cfg = d1.cfg.clone();
    drop(c1);
    d1.stop();
    c2.call("group.leave", json!({}));
    assert!(d2cfg.join("identity/parting.json").exists());
    drop(c2);
    d2.stop();
    let d2 = Netd::spawn(&d2cfg, &lan, "Laptop", None);
    let d1 = Netd::spawn(&d1cfg, &lan, "Desk PC", None);
    let mut c1 = d1.client();
    wait_members(&mut c1, 1, 60);
    let t = Instant::now();
    while d2cfg.join("identity/parting.json").exists() {
        assert!(t.elapsed() < Duration::from_secs(10), "parting.json kept after everyone was told");
        std::thread::sleep(Duration::from_millis(100));
    }
    drop(d2);
}
