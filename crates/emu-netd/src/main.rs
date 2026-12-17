//! emu-netd: Emulator Menu's device network sidecar.
//!
//! Started by the menu server (Node) with `--config-dir <dir>`. Protocol with the parent:
//! 1. stdin, first line: `{"token":"<64 hex>","wrapKey":null|"<64 hex>"}`. stdin then stays open; EOF = parent gone,
//!    netd exits within 2 s.
//! 2. stdout, first line: `{"event":"ready","port":<control port>,"deviceId":"..","locked":false,"version":".."}`.
//! 3. Control socket on 127.0.0.1:<port> (never another interface): NDJSON; first client line `{"auth":"<token>"}`.
//!
//! Logs go to stderr and never contain the token, wrap key, codes, SAS, pairing secrets, keys or vault contents.

mod app;
mod blob;
mod control;
mod farewell;
mod files;
mod log;
mod mdns;
mod mesh;
mod net;
mod settings;
mod testlan;
mod vault;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncBufReadExt;
use zeroize::Zeroizing;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone)]
pub struct Args {
    pub config_dir: PathBuf,
    pub name: Option<String>,
    pub platform: Option<String>,
    pub kind: Option<String>,
}

fn usage() -> ! {
    eprintln!("usage: emu-netd --config-dir <dir> [--name <device name>] [--platform linux|win32|darwin|android|ios] [--kind desktop|headless|phone|tablet]");
    std::process::exit(2);
}

fn parse_args() -> Args {
    let mut it = std::env::args().skip(1);
    let (mut config_dir, mut name, mut platform, mut kind) = (None, None, None, None);
    while let Some(a) = it.next() {
        let mut val = || it.next().unwrap_or_else(|| usage());
        match a.as_str() {
            "--config-dir" => config_dir = Some(PathBuf::from(val())),
            "--name" => name = Some(val()),
            "--platform" => platform = Some(val()),
            "--kind" => kind = Some(val()),
            "--version" => {
                println!("{VERSION}");
                std::process::exit(0);
            }
            _ => usage(),
        }
    }
    let Some(config_dir) = config_dir else { usage() };
    if !config_dir.is_absolute() {
        eprintln!("emu-netd: --config-dir must be an absolute path");
        std::process::exit(2);
    }
    Args { config_dir, name, platform, kind }
}

/// Test LAN mode: only in debug builds or with `--features test-lan`.
fn test_lan_dir() -> Option<PathBuf> {
    let v = std::env::var_os("EMU_NETD_TEST_LAN_DIR").filter(|v| !v.is_empty())?;
    if !(cfg!(debug_assertions) || cfg!(feature = "test-lan")) {
        eprintln!("emu-netd: EMU_NETD_TEST_LAN_DIR is not allowed in this build");
        std::process::exit(2);
    }
    let p = PathBuf::from(v);
    if !p.is_absolute() {
        eprintln!("emu-netd: EMU_NETD_TEST_LAN_DIR must be absolute");
        std::process::exit(2);
    }
    Some(p)
}

pub struct Handshake {
    pub token: Zeroizing<[u8; 32]>,
    pub wrap_key: Option<Zeroizing<[u8; 32]>>,
}

fn parse_handshake(line: &str) -> Result<Handshake, &'static str> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Raw {
        token: String,
        #[serde(default)]
        wrap_key: Option<String>,
    }
    let raw: Raw = serde_json::from_str(line).map_err(|_| "handshake is not valid JSON")?;
    let raw_token = Zeroizing::new(raw.token);
    let raw_wrap = Zeroizing::new(raw.wrap_key);
    let hex32 = |s: &str| -> Result<Zeroizing<[u8; 32]>, &'static str> {
        if s.len() != 64 {
            return Err("handshake values must be 64 hex characters");
        }
        let v = Zeroizing::new(emu_core::hex_decode(s).map_err(|_| "handshake values must be hex")?);
        let mut out = Zeroizing::new([0u8; 32]);
        out.copy_from_slice(&v);
        Ok(out)
    };
    let token = hex32(&raw_token)?;
    let wrap_key = match raw_wrap.as_deref() {
        Some(k) => Some(hex32(k)?),
        None => None,
    };
    Ok(Handshake { token, wrap_key })
}

#[tokio::main]
async fn main() {
    let args = parse_args();
    let test_lan = test_lan_dir();

    // 1. Handshake on stdin (10 s).
    let mut stdin = tokio::io::BufReader::new(tokio::io::stdin());
    let mut line = Zeroizing::new(String::new());
    match tokio::time::timeout(Duration::from_secs(10), stdin.read_line(&mut line)).await {
        Ok(Ok(n)) if n > 0 && n < 4096 => {}
        _ => {
            eprintln!("emu-netd: no handshake on stdin");
            std::process::exit(2);
        }
    }
    let hs = match parse_handshake(line.trim()) {
        Ok(h) => h,
        Err(m) => {
            eprintln!("emu-netd: {m}");
            std::process::exit(2);
        }
    };
    drop(line);

    // 2. Identity, profile, group.
    let app = app::App::open(&args, test_lan.clone(), hs.wrap_key.as_deref());
    let app = Arc::new(app);

    // 3. Control socket (127.0.0.1 only).
    let listener = match tokio::net::TcpListener::bind(("127.0.0.1", 0)).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("emu-netd: cannot bind control socket: {}", e.kind());
            std::process::exit(1);
        }
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);

    // 4. iroh endpoint (not while locked).
    if !app.is_locked() {
        if let Err(e) = net::start(app.clone()).await {
            app.log("error", &format!("network endpoint failed to start: {e}"));
        }
    }

    // 5. Ready line.
    let ready = serde_json::json!({
        "event": "ready",
        "port": port,
        "deviceId": app.device_id(),
        "locked": app.is_locked(),
        "version": VERSION,
    });
    println!("{ready}");

    tokio::spawn(control::serve(listener, app.clone(), hs.token));
    tokio::spawn(app::ticker(app.clone()));
    tokio::spawn(mesh::manager(app.clone()));
    tokio::spawn(vault::manager(app.clone()));

    // 6. Exit when stdin closes (parent gone) or on a signal.
    let mut sink = Vec::new();
    let stdin_eof = async move {
        loop {
            sink.clear();
            match stdin.read_until(b'\n', &mut sink).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {} // nothing else is expected on stdin; ignore
            }
        }
    };
    tokio::select! {
        _ = stdin_eof => {}
        _ = tokio::signal::ctrl_c() => {}
    }
    let _ = tokio::time::timeout(Duration::from_millis(1500), app.shutdown()).await;
    std::process::exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handshake_parsing() {
        let t = "ab".repeat(32);
        let h = parse_handshake(&format!(r#"{{"token":"{t}","wrapKey":null}}"#)).unwrap();
        assert_eq!(h.token[0], 0xab);
        assert!(h.wrap_key.is_none());
        let h = parse_handshake(&format!(r#"{{"token":"{t}","wrapKey":"{t}"}}"#)).unwrap();
        assert!(h.wrap_key.is_some());
        assert!(parse_handshake(r#"{"token":"abc"}"#).is_err());
        assert!(parse_handshake(&format!(r#"{{"token":"{}"}}"#, "zz".repeat(32))).is_err());
        assert!(parse_handshake(&format!(r#"{{"token":"{t}","extra":1}}"#)).is_err());
        assert!(parse_handshake("not json").is_err());
    }
}
