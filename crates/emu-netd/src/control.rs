//! Control socket: TCP on 127.0.0.1 only, NDJSON, max line 1 MiB.
//!
//! First client line must be `{"auth":"<64 hex token>"}` within 5 s (constant-time compare). Wrong or missing -> the
//! connection is closed; 3 wrong tokens within 10 s -> new connections are closed at once for 10 s. After auth netd
//! sends `{"event":"authed","data":{"version":".."}}`, then requests `{id, method, params}` get
//! `{id, ok:true, result}` / `{id, ok:false, error:{code, message}}`, and events `{event, data}` are pushed.

use crate::app::App;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

pub const MAX_LINE: usize = 1 << 20;
const AUTH_TIMEOUT: Duration = Duration::from_secs(5);
const FAIL_WINDOW: Duration = Duration::from_secs(10);
const BLOCK_FOR: Duration = Duration::from_secs(10);
const MAX_FAILS: usize = 3;

#[derive(Default)]
struct Guard {
    fails: VecDeque<Instant>,
    blocked_until: Option<Instant>,
}

impl Guard {
    fn blocked(&self, now: Instant) -> bool {
        self.blocked_until.is_some_and(|t| now < t)
    }
    fn fail(&mut self, now: Instant) {
        while self.fails.front().is_some_and(|t| now.duration_since(*t) >= FAIL_WINDOW) {
            self.fails.pop_front();
        }
        self.fails.push_back(now);
        if self.fails.len() >= MAX_FAILS {
            self.fails.clear();
            self.blocked_until = Some(now + BLOCK_FOR);
        }
    }
}

pub async fn serve(listener: TcpListener, app: Arc<App>, token: Zeroizing<[u8; 32]>) {
    let token = Arc::new(token);
    let guard = Arc::new(Mutex::new(Guard::default()));
    loop {
        let Ok((sock, peer)) = listener.accept().await else { continue };
        if !peer.ip().is_loopback() {
            continue; // cannot happen with a 127.0.0.1 bind; belt and braces
        }
        if guard.lock().unwrap_or_else(|p| p.into_inner()).blocked(Instant::now()) {
            drop(sock);
            continue;
        }
        let (app, token, guard) = (app.clone(), token.clone(), guard.clone());
        tokio::spawn(async move {
            let _ = sock.set_nodelay(true);
            handle(sock, app, token, guard).await;
        });
    }
}

/// Read one line of at most MAX_LINE bytes (without the newline). `None` on EOF, error or over-long line.
async fn read_line<R: tokio::io::AsyncBufRead + Unpin>(r: &mut R, buf: &mut Vec<u8>) -> Option<()> {
    buf.clear();
    loop {
        let avail = r.fill_buf().await.ok()?;
        if avail.is_empty() {
            return None;
        }
        if let Some(pos) = avail.iter().position(|&b| b == b'\n') {
            if buf.len() + pos > MAX_LINE {
                return None;
            }
            buf.extend_from_slice(&avail[..pos]);
            r.consume(pos + 1);
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            return Some(());
        }
        let n = avail.len();
        if buf.len() + n > MAX_LINE {
            return None;
        }
        buf.extend_from_slice(avail);
        r.consume(n);
    }
}

fn check_auth(line: &[u8], token: &[u8; 32]) -> bool {
    let Ok(v) = serde_json::from_slice::<Value>(line) else { return false };
    let Some(s) = v.get("auth").and_then(|a| a.as_str()) else { return false };
    if s.len() != 64 {
        return false;
    }
    let Ok(got) = emu_core::hex_decode(s) else { return false };
    let got = Zeroizing::new(got);
    bool::from(got.as_slice().ct_eq(token.as_slice()))
}

async fn handle(sock: TcpStream, app: Arc<App>, token: Arc<Zeroizing<[u8; 32]>>, guard: Arc<Mutex<Guard>>) {
    let (rd, mut wr) = sock.into_split();
    let mut rd = BufReader::new(rd);
    let mut line = Vec::new();
    let authed = matches!(tokio::time::timeout(AUTH_TIMEOUT, read_line(&mut rd, &mut line)).await, Ok(Some(())))
        && check_auth(&line, &token);
    line.iter_mut().for_each(|b| *b = 0);
    if !authed {
        guard.lock().unwrap_or_else(|p| p.into_inner()).fail(Instant::now());
        app.log("warn", "control connection with a wrong or missing token was closed");
        return;
    }

    // One writer task: responses and events.
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let mut events = app.subscribe();
    let ev_tx = tx.clone();
    let ev_task = tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(line) => {
                    if ev_tx.send(line.to_string()).is_err() {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            }
        }
    });
    let w_task = tokio::spawn(async move {
        while let Some(mut l) = rx.recv().await {
            l.push('\n');
            if wr.write_all(l.as_bytes()).await.is_err() {
                break;
            }
        }
    });
    let _ = tx.send(json!({ "event": "authed", "data": { "version": crate::VERSION } }).to_string());

    while read_line(&mut rd, &mut line).await.is_some() {
        let req: Value = match serde_json::from_slice(&line) {
            Ok(v) => v,
            Err(_) => {
                let _ = tx.send(json!({ "id": null, "ok": false, "error": { "code": "bad_request", "message": "not JSON" } }).to_string());
                continue;
            }
        };
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("").to_string();
        let params = req.get("params").cloned().unwrap_or(Value::Null);
        let resp = match app.call(&method, &params) {
            Ok(result) => json!({ "id": id, "ok": true, "result": result }),
            Err(e) => json!({ "id": id, "ok": false, "error": { "code": e.code, "message": e.message } }),
        };
        if tx.send(resp.to_string()).is_err() {
            break;
        }
    }
    ev_task.abort();
    drop(tx);
    let _ = w_task.await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guard_blocks_after_three_fails_in_window() {
        let mut g = Guard::default();
        let t = Instant::now();
        g.fail(t);
        g.fail(t + Duration::from_secs(1));
        assert!(!g.blocked(t + Duration::from_secs(1)));
        g.fail(t + Duration::from_secs(2));
        assert!(g.blocked(t + Duration::from_secs(3)));
        assert!(!g.blocked(t + Duration::from_secs(13)));
        // Spread out: never blocks.
        let mut g = Guard::default();
        for i in 0..10 {
            g.fail(t + Duration::from_secs(6 * i));
        }
        assert!(!g.blocked(t + Duration::from_secs(60)));
    }

    #[test]
    fn auth_compare() {
        let tok = [0xabu8; 32];
        assert!(check_auth(format!(r#"{{"auth":"{}"}}"#, "ab".repeat(32)).as_bytes(), &tok));
        assert!(!check_auth(format!(r#"{{"auth":"{}"}}"#, "ac".repeat(32)).as_bytes(), &tok));
        assert!(!check_auth(br#"{"auth":"ab"}"#, &tok));
        assert!(!check_auth(b"garbage", &tok));
    }
}
