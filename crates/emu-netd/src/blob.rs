//! `emumenu/blob/1`: serving registered files to members and downloading them from up to 3 members at once.
//!
//! One bi stream per request. Requests (JSON frame): `{t:'chunks', sha256}` -> `{t:'chunks', chunkSize, size, hashes}`
//! (sha256 per 8 MiB chunk, cached in `<configDir>/netd/chunks/<sha256>.json`); `{t:'get', sha256, offset, length}` ->
//! `{t:'data', length}` followed by `length` raw bytes; errors `{t:'error', code}` with `unknown | busy | paused |
//! not-member`. Only files Node registered with `serve.set` are read (read-only), and size + mtime are checked again
//! before serving; a changed file leaves the catalog until Node registers it again.
//!
//! Downloads write `<dest>.part` and the sidecar `<dest>.part.json` (resume across restarts), verify each chunk's
//! sha256 (a bad chunk marks that source bad for the job; the chunk is fetched elsewhere) and the full sha256 at the
//! end, then emit `transfer.done`; Node renames `.part` into place. With a game running (and `pauseWhilePlaying`) no
//! chunk is fetched or served.

use crate::app::{App, CallError};
use crate::mesh::{self, file_stamp, ServeEntry, CONNECT_TIMEOUT};
use crate::net::ALPN_BLOB;
use crate::{files, log};
use emu_core::transfer::{self, chunk_count, chunk_range, PartFile, Scheduler, CHUNK_SIZE};
use emu_core::{catalog::is_sha256_hex, wire};
use iroh::endpoint::{Connection, RecvStream, SendStream, VarInt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;

const MAX_ACTIVE_JOBS: usize = 2;
const MAX_SERVING: usize = 16;
const CHUNK_TIMEOUT: Duration = Duration::from_secs(120);
const HASH_TIMEOUT: Duration = Duration::from_secs(1800);

#[derive(Serialize, Deserialize, Debug)]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Req {
    Chunks { sha256: String },
    Get { sha256: String, offset: u64, length: u64 },
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Res {
    Chunks { chunk_size: u64, size: u64, hashes: Vec<String> },
    Data { length: u64 },
    Error { code: String },
}

fn err(code: &'static str, message: impl Into<String>) -> CallError {
    CallError { code, message: message.into() }
}

async fn read_frame(recv: &mut RecvStream) -> Option<Vec<u8>> {
    let mut h = [0u8; 4];
    recv.read_exact(&mut h).await.ok()?;
    let n = wire::payload_len(h).ok()?;
    let mut buf = vec![0u8; n];
    recv.read_exact(&mut buf).await.ok()?;
    Some(buf)
}

async fn write_frame<T: Serialize>(send: &mut SendStream, v: &T) -> bool {
    match wire::encode_json(v) {
        Ok(b) => send.write_all(&b).await.is_ok(),
        Err(_) => false,
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Serving

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChunkCache {
    size: u64,
    mtime_ms: u64,
    chunk_size: u64,
    hashes: Vec<String>,
}

/// Chunk hashes of a served file (cached by sha256 + size + mtime). Also checks the full sha256 Node gave us.
fn chunk_hashes_blocking(dir: &Path, e: &ServeEntry) -> Result<Vec<String>, &'static str> {
    let cache_path = dir.join("chunks").join(format!("{}.json", e.item.sha256));
    if let Some(c) = files::read_json::<ChunkCache>(&cache_path) {
        if c.size == e.size && c.mtime_ms == e.mtime_ms && c.chunk_size == CHUNK_SIZE && c.hashes.len() == chunk_count(e.size) {
            return Ok(c.hashes);
        }
    }
    use sha2::Digest;
    let mut f = std::fs::File::open(&e.path).map_err(|_| "unknown")?;
    let mut full = sha2::Sha256::new();
    let mut hashes = Vec::with_capacity(chunk_count(e.size));
    let mut buf = vec![0u8; 1 << 20];
    for i in 0..chunk_count(e.size) {
        let (_, len) = chunk_range(e.size, i);
        let mut h = sha2::Sha256::new();
        let mut left = len as usize;
        while left > 0 {
            let n = left.min(buf.len());
            f.read_exact(&mut buf[..n]).map_err(|_| "unknown")?;
            h.update(&buf[..n]);
            full.update(&buf[..n]);
            left -= n;
        }
        hashes.push(emu_core::hex_encode(&h.finalize()));
    }
    if emu_core::hex_encode(&full.finalize()) != e.item.sha256 {
        return Err("mismatch");
    }
    let _ = files::write_json(&cache_path, &serde_json::to_value(ChunkCache { size: e.size, mtime_ms: e.mtime_ms, chunk_size: CHUNK_SIZE, hashes: hashes.clone() }).unwrap_or(Value::Null));
    Ok(hashes)
}

fn read_range_blocking(path: &Path, offset: u64, length: u64) -> std::io::Result<Vec<u8>> {
    let mut f = std::fs::OpenOptions::new().read(true).open(path)?;
    f.seek(SeekFrom::Start(offset))?;
    let mut buf = vec![0u8; length as usize];
    f.read_exact(&mut buf)?;
    Ok(buf)
}

/// An accepted blob/1 connection from a member.
pub async fn serve_conn(app: Arc<App>, conn: Connection, remote: String) {
    loop {
        let Ok((send, recv)) = conn.accept_bi().await else { break };
        if !app.is_member(&remote) {
            conn.close(VarInt::from_u32(crate::net::CLOSE_NOT_MEMBER), b"not a member");
            break;
        }
        tokio::spawn(serve_req(app.clone(), send, recv));
    }
}

async fn serve_req(app: Arc<App>, mut send: SendStream, mut recv: RecvStream) {
    let Some(buf) = tokio::time::timeout(Duration::from_secs(10), read_frame(&mut recv)).await.ok().flatten() else { return };
    let res = match wire::decode_json::<Req>(&buf) {
        Ok(r) => r,
        Err(_) => return,
    };
    let e_code = |c: &str| Res::Error { code: c.into() };
    let mesh = &app.mesh;
    match res {
        Req::Chunks { sha256 } => {
            let entry = mesh.lock().serve.get(&sha256).cloned();
            let Some(entry) = entry else {
                write_frame(&mut send, &e_code("unknown")).await;
                let _ = send.finish();
                return;
            };
            if mesh.paused() {
                write_frame(&mut send, &e_code("paused")).await;
                let _ = send.finish();
                return;
            }
            if file_stamp(&entry.path) != Some((entry.size, entry.mtime_ms)) {
                mesh::unserve_changed(&app, &sha256);
                write_frame(&mut send, &e_code("unknown")).await;
                let _ = send.finish();
                return;
            }
            if !mesh.lock().hashing.insert(sha256.clone()) {
                write_frame(&mut send, &e_code("busy")).await;
                let _ = send.finish();
                return;
            }
            let dir = mesh.dir.clone();
            let e2 = entry.clone();
            let r = tokio::task::spawn_blocking(move || chunk_hashes_blocking(&dir, &e2)).await.unwrap_or(Err("unknown"));
            mesh.lock().hashing.remove(&sha256);
            match r {
                Ok(hashes) => {
                    write_frame(&mut send, &Res::Chunks { chunk_size: CHUNK_SIZE, size: entry.size, hashes }).await;
                }
                Err(why) => {
                    if why == "mismatch" {
                        app.log("warn", "a registered file does not match its sha256; it is no longer offered");
                        mesh.lock().serve.remove(&sha256);
                        mesh::unserve_changed(&app, &sha256);
                    }
                    write_frame(&mut send, &e_code("unknown")).await;
                }
            }
        }
        Req::Get { sha256, offset, length } => {
            if mesh.paused() {
                write_frame(&mut send, &e_code("paused")).await;
                let _ = send.finish();
                return;
            }
            let entry = mesh.lock().serve.get(&sha256).cloned();
            let Some(entry) = entry.filter(|e| length <= CHUNK_SIZE && offset.checked_add(length).is_some_and(|end| end <= e.size)) else {
                write_frame(&mut send, &e_code("unknown")).await;
                let _ = send.finish();
                return;
            };
            let busy = {
                let mut m = mesh.lock();
                let busy = m.serving >= MAX_SERVING;
                if !busy {
                    m.serving += 1;
                }
                busy
            };
            if busy {
                write_frame(&mut send, &e_code("busy")).await;
                let _ = send.finish();
                return;
            }
            let ok = file_stamp(&entry.path) == Some((entry.size, entry.mtime_ms));
            let data = if ok {
                let p = entry.path.clone();
                tokio::task::spawn_blocking(move || read_range_blocking(&p, offset, length)).await.ok().and_then(|r| r.ok())
            } else {
                None
            };
            match data {
                Some(d) => {
                    if write_frame(&mut send, &Res::Data { length: d.len() as u64 }).await {
                        let _ = send.write_all(&d).await;
                    }
                }
                None => {
                    if !ok {
                        mesh::unserve_changed(&app, &sha256);
                    }
                    write_frame(&mut send, &e_code("unknown")).await;
                }
            }
            mesh.lock().serving -= 1;
        }
    }
    let _ = send.finish();
    let _ = tokio::time::timeout(Duration::from_secs(5), send.stopped()).await;
}

// ---------------------------------------------------------------------------------------------------------------------
// Downloading

pub struct Job {
    pub id: String,
    pub sha256: String,
    pub size: u64,
    pub part_path: PathBuf,
    pub state: &'static str,
    pub received: u64,
    pub resumed_from: u64,
    pub bytes_per_sec: u64,
    pub sources: Vec<String>,
    pub active: Vec<String>,
    pub message: Option<String>,
    cancel: watch::Sender<bool>,
    last_emit: Instant,
    /// Distinguishes a restarted job (same id) from a cancelled run that is still winding down.
    run: u64,
}

static RUNS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

impl Job {
    fn view(&self) -> Value {
        json!({
            "jobId": self.id, "sha256": self.sha256, "size": self.size, "partPath": self.part_path.to_string_lossy(),
            "state": self.state, "received": self.received, "resumedFrom": self.resumed_from, "bytesPerSec": self.bytes_per_sec,
            "sources": self.sources, "activeSources": self.active, "message": self.message,
        })
    }
    fn terminal(&self) -> bool {
        matches!(self.state, "done" | "failed" | "cancelled")
    }
}

fn set_state(app: &App, job_id: &str, run: u64, state: &'static str, message: Option<String>) {
    let v = {
        let mut m = app.mesh.lock();
        let Some(j) = m.jobs.get_mut(job_id).filter(|j| j.run == run) else { return };
        if j.terminal() || (j.state == state && j.message == message) {
            return;
        }
        j.state = state;
        j.message = message;
        j.last_emit = Instant::now();
        j.view()
    };
    app.emit("transfer.progress", v);
}

fn progress(app: &App, job_id: &str, run: u64, received: u64, rate: u64, active: Vec<String>, force: bool) {
    let v = {
        let mut m = app.mesh.lock();
        let Some(j) = m.jobs.get_mut(job_id).filter(|j| j.run == run && !j.terminal()) else { return };
        j.received = received;
        j.bytes_per_sec = rate;
        j.active = active;
        if !force && j.last_emit.elapsed() < Duration::from_millis(300) {
            return;
        }
        j.last_emit = Instant::now();
        j.view()
    };
    app.emit("transfer.progress", v);
}

/// `p` with symlinks (and on Windows the `\\?\` form) resolved: the deepest existing ancestor is canonicalized and the
/// rest is appended as is. Both sides of a root comparison go through this, so they are always in the same form.
fn canonical_lenient(p: &Path) -> PathBuf {
    let mut rest: Vec<std::ffi::OsString> = vec![];
    let mut cur = p;
    loop {
        if let Ok(real) = std::fs::canonicalize(cur) {
            return rest.iter().rev().fold(real, |acc, c| acc.join(c));
        }
        match (cur.parent(), cur.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_os_string());
                cur = parent;
            }
            _ => return p.to_path_buf(),
        }
    }
}

/// Is `p` a `.part` file inside one of Node's registered roots? Only canonical forms are compared (`roots` are stored
/// canonical, and Node sends the plain path), so Windows `\\?\C:\..` roots and symlinked folders both work.
fn part_path_ok(roots: &[PathBuf], p: &Path) -> bool {
    if p.extension().and_then(|e| e.to_str()) != Some("part") || roots.is_empty() {
        return false;
    }
    let Some(parent) = p.parent() else { return false };
    let real_parent = canonical_lenient(parent);
    roots.iter().any(|r| real_parent.starts_with(canonical_lenient(r))) && std::fs::symlink_metadata(p).map(|m| !m.file_type().is_symlink()).unwrap_or(true)
}

pub fn call(app: &Arc<App>, method: &str, p: &Value) -> Result<Value, CallError> {
    let s = |k: &str| p.get(k).and_then(|v| v.as_str());
    match method {
        "transfer.start" => {
            let job_id = s("jobId").filter(|j| !j.is_empty() && j.len() <= 64 && j.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')).ok_or_else(|| err("bad_request", "jobId: 1..64 of [A-Za-z0-9_-]"))?;
            let sha256 = s("sha256").filter(|h| is_sha256_hex(h)).ok_or_else(|| err("bad_request", "sha256 must be 64 lower-case hex"))?;
            let size = p.get("size").and_then(|v| v.as_u64()).filter(|n| *n <= transfer::MAX_SIZE).ok_or_else(|| err("bad_request", "size"))?;
            let part = s("partPath").and_then(mesh::clean_abs).ok_or_else(|| err("bad_request", "partPath must be an absolute path"))?;
            let want_sources: Option<Vec<String>> = p.get("sources").and_then(|v| serde_json::from_value(v.clone()).ok());
            let mut m = app.mesh.lock();
            if !part_path_ok(&m.roots, &part) {
                return Err(err("bad_path", "partPath must end in .part and be inside a folder registered with paths.set"));
            }
            if let Some(j) = m.jobs.get(job_id) {
                if !j.terminal() {
                    return Ok(j.view());
                }
            }
            if m.jobs.values().any(|j| !j.terminal() && j.part_path == part) {
                return Err(err("busy", "another job writes that file"));
            }
            if m.jobs.values().filter(|j| !j.terminal()).count() >= MAX_ACTIVE_JOBS {
                return Err(err("busy", "two downloads are already running"));
            }
            let (tx, rx) = watch::channel(false);
            let job = Job {
                id: job_id.into(),
                sha256: sha256.into(),
                size,
                part_path: part.clone(),
                state: "connecting",
                received: 0,
                resumed_from: 0,
                bytes_per_sec: 0,
                sources: vec![],
                active: vec![],
                message: None,
                cancel: tx,
                last_emit: Instant::now(),
                run: RUNS.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            };
            let v = job.view();
            let run = job.run;
            m.jobs.insert(job_id.into(), job);
            drop(m);
            tokio::spawn(run_job(app.clone(), JobCtx { id: job_id.to_string(), run }, sha256.to_string(), size, part, want_sources, rx));
            Ok(v)
        }
        "transfer.cancel" => {
            let job_id = s("jobId").ok_or_else(|| err("bad_request", "jobId required"))?;
            let discard = p.get("discard").and_then(|v| v.as_bool()).unwrap_or(false);
            let mut m = app.mesh.lock();
            let j = m.jobs.get_mut(job_id).ok_or_else(|| err("not_found", "no such job"))?;
            let part = j.part_path.clone();
            if !j.terminal() {
                let _ = j.cancel.send(true);
                j.state = "cancelled";
            }
            let v = j.view();
            drop(m);
            if discard {
                let _ = std::fs::remove_file(&part);
                let _ = std::fs::remove_file(sidecar_path(&part));
            }
            app.emit("transfer.progress", v.clone());
            Ok(v)
        }
        "transfer.list" => {
            let m = app.mesh.lock();
            let mut v: Vec<Value> = m.jobs.values().map(|j| j.view()).collect();
            v.sort_by(|a, b| a["jobId"].as_str().cmp(&b["jobId"].as_str()));
            Ok(Value::Array(v))
        }
        "transfer.forget" => {
            let job_id = s("jobId").ok_or_else(|| err("bad_request", "jobId required"))?;
            let mut m = app.mesh.lock();
            if m.jobs.get(job_id).is_some_and(|j| j.terminal()) {
                m.jobs.remove(job_id);
            }
            Ok(json!({ "ok": true }))
        }
        _ => Err(err("unknown_method", format!("unknown method {method}"))),
    }
}

pub fn sidecar_path(part: &Path) -> PathBuf {
    let mut s = part.as_os_str().to_owned();
    s.push(".json");
    PathBuf::from(s)
}

/// Atomic sidecar write next to the download (no chmod of the user's folder).
fn save_sidecar(part: &Path, pf: &PartFile) -> std::io::Result<()> {
    let side = sidecar_path(part);
    let mut tmp = side.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, pf.encode())?;
    std::fs::rename(&tmp, &side)
}

async fn blob_conn(app: &App, dev: &str) -> Result<Connection, String> {
    if let Some(c) = app.mesh.lock().blob_conns.get(dev) {
        if c.close_reason().is_none() {
            return Ok(c.clone());
        }
    }
    let ep = app.lock().endpoint.clone().ok_or("network unavailable")?;
    let addr = mesh::endpoint_addr(app, dev).ok_or("bad device id")?;
    let c = tokio::time::timeout(CONNECT_TIMEOUT, ep.connect(addr, ALPN_BLOB)).await.map_err(|_| "offline".to_string())?.map_err(|_| "offline".to_string())?;
    app.mesh.lock().blob_conns.insert(dev.to_string(), c.clone());
    Ok(c)
}

enum Fetch {
    Ok(Vec<u8>),
    Remote(String),
    Net,
}

async fn request(app: &App, dev: &str, req: &Req, max_data: u64) -> (Option<Res>, Fetch) {
    let conn = match blob_conn(app, dev).await {
        Ok(c) => c,
        Err(_) => return (None, Fetch::Net),
    };
    let run = async {
        let (mut send, mut recv) = conn.open_bi().await.ok()?;
        if !write_frame(&mut send, req).await {
            return None;
        }
        let _ = send.finish();
        let buf = read_frame(&mut recv).await?;
        let res: Res = wire::decode_json(&buf).ok()?;
        if let Res::Data { length } = &res {
            if *length > max_data {
                return None;
            }
            let mut data = vec![0u8; *length as usize];
            recv.read_exact(&mut data).await.ok()?;
            return Some((res, Some(data)));
        }
        Some((res, None))
    };
    match tokio::time::timeout(if matches!(req, Req::Chunks { .. }) { HASH_TIMEOUT } else { CHUNK_TIMEOUT }, run).await {
        Ok(Some((Res::Error { code }, _))) => (None, Fetch::Remote(code)),
        Ok(Some((r, Some(d)))) => (Some(r), Fetch::Ok(d)),
        Ok(Some((r, None))) => (Some(r), Fetch::Ok(vec![])),
        _ => {
            app.mesh.lock().blob_conns.remove(dev);
            (None, Fetch::Net)
        }
    }
}

struct Shared {
    part: PartFile,
    sched: Scheduler,
    file: Arc<std::fs::File>,
    received: u64,
    since: Instant,
    since_bytes: u64,
    active: Vec<String>,
    waiting_reason: Option<&'static str>,
}

fn write_at(f: &std::fs::File, off: u64, data: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        f.write_all_at(data, off)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        let mut done = 0;
        while done < data.len() {
            let n = f.seek_write(&data[done..], off + done as u64)?;
            if n == 0 {
                return Err(std::io::ErrorKind::WriteZero.into());
            }
            done += n;
        }
        Ok(())
    }
}

#[derive(Clone)]
struct JobCtx {
    id: String,
    run: u64,
}

fn finish(app: &App, job: &JobCtx, state: &'static str, message: Option<String>, event: &str, extra: Value) {
    let live = app.mesh.lock().jobs.get(&job.id).is_some_and(|j| j.run == job.run && !j.terminal());
    if !live {
        return;
    }
    set_state(app, &job.id, job.run, state, message.clone());
    let mut v = extra;
    v["jobId"] = json!(job.id);
    if let Some(m) = message {
        v["message"] = json!(m);
    }
    app.emit(event, v);
}

async fn run_job(app: Arc<App>, job: JobCtx, sha256: String, size: u64, part: PathBuf, want: Option<Vec<String>>, mut cancel: watch::Receiver<bool>) {
    let cancelled = |c: &watch::Receiver<bool>| *c.borrow();
    // 1. Sources
    let all = app.mesh.sources_for(&sha256);
    let candidates: Vec<(String, bool)> = match &want {
        Some(w) => all.into_iter().filter(|(d, _)| w.contains(d)).collect(),
        None => all,
    };
    if candidates.is_empty() {
        finish(&app, &job, "failed", Some("No paired device offers this file.".into()), "transfer.failed", json!({ "code": "no_source" }));
        return;
    }
    // 2. Resume from the sidecar, or fetch the chunk list
    let side = sidecar_path(&part);
    let mut pf = std::fs::read(&side).ok().and_then(|raw| PartFile::decode(&raw, &sha256, size).ok()).filter(|_| std::fs::metadata(&part).is_ok_and(|m| m.len() == size));
    if pf.is_none() {
        let mut got = None;
        'outer: for round in 0..u32::MAX {
            for (dev, _) in &candidates {
                if cancelled(&cancel) {
                    return;
                }
                while app.mesh.paused() {
                    set_state(&app, &job.id, job.run, "paused", Some("Paused while a game is running.".into()));
                    if tokio::time::timeout(Duration::from_millis(500), cancel.changed()).await.is_ok() {
                        return;
                    }
                }
                match request(&app, dev, &Req::Chunks { sha256: sha256.clone() }, 0).await {
                    (Some(Res::Chunks { chunk_size, size: s, hashes }), _) if s == size && transfer::validate_chunk_list(size, chunk_size, &hashes).is_ok() => {
                        got = Some(hashes);
                        break 'outer;
                    }
                    (_, Fetch::Remote(code)) if code == "paused" => set_state(&app, &job.id, job.run, "waiting", Some("The other device is running a game.".into())),
                    _ => set_state(&app, &job.id, job.run, "waiting", Some("Waiting for a device that has this file.".into())),
                }
            }
            let delay = Duration::from_secs((2u64 << round.min(4)).min(30));
            if tokio::time::timeout(delay, cancel.changed()).await.is_ok() {
                return;
            }
        }
        let hashes = got.unwrap_or_default();
        pf = match PartFile::new(&sha256, size, hashes) {
            Ok(p) => Some(p),
            Err(e) => {
                finish(&app, &job, "failed", Some(format!("bad chunk list: {e}")), "transfer.failed", json!({ "code": "bad_source" }));
                return;
            }
        };
        let created = std::fs::OpenOptions::new().write(true).create(true).truncate(true).open(&part).and_then(|f| f.set_len(size));
        if let Err(e) = created.and_then(|_| save_sidecar(&part, pf.as_ref().unwrap())) {
            finish(&app, &job, "failed", Some(format!("cannot write the download: {}", e.kind())), "transfer.failed", json!({ "code": "io" }));
            return;
        }
    }
    let mut pf = pf.unwrap();
    let file = match std::fs::OpenOptions::new().write(true).open(&part) {
        Ok(f) => Arc::new(f),
        Err(e) => {
            finish(&app, &job, "failed", Some(format!("cannot open the download: {}", e.kind())), "transfer.failed", json!({ "code": "io" }));
            return;
        }
    };
    let sources = transfer::pick_sources(&candidates, &pf.bad_sources);
    if sources.is_empty() {
        let _ = std::fs::remove_file(&part);
        let _ = std::fs::remove_file(&side);
        finish(&app, &job, "failed", Some("Every device that has this file sent damaged data.".into()), "transfer.failed", json!({ "code": "bad_source" }));
        return;
    }
    pf.sources = sources.clone();
    let resumed = pf.received();
    {
        let mut m = app.mesh.lock();
        if let Some(j) = m.jobs.get_mut(&job.id).filter(|j| j.run == job.run) {
            j.resumed_from = resumed;
            j.received = resumed;
            j.sources = sources.clone();
        }
    }
    if resumed > 0 {
        app.log("info", &format!("resuming a download at {} of {} bytes", resumed, size));
    }
    let shared = Arc::new(Mutex::new(Shared { sched: Scheduler::new(pf.missing()), part: pf, file, received: resumed, since: Instant::now(), since_bytes: resumed, active: vec![], waiting_reason: None }));
    set_state(&app, &job.id, job.run, "downloading", None);

    // 3. Workers, one per source
    let mut workers = vec![];
    for dev in sources {
        workers.push(tokio::spawn(worker(app.clone(), job.clone(), sha256.clone(), size, part.clone(), dev, shared.clone(), cancel.clone())));
    }
    for w in workers {
        let _ = w.await;
    }
    if cancelled(&cancel) {
        let sh = shared.lock().unwrap_or_else(|p| p.into_inner());
        let _ = save_sidecar(&part, &sh.part);
        return;
    }
    let (complete, bad) = {
        let sh = shared.lock().unwrap_or_else(|p| p.into_inner());
        (sh.part.is_complete(), !sh.part.bad_sources.is_empty())
    };
    if !complete {
        if bad {
            let _ = std::fs::remove_file(&part);
            let _ = std::fs::remove_file(&side);
            finish(&app, &job, "failed", Some("The file arrived damaged and no other device has it.".into()), "transfer.failed", json!({ "code": "bad_source" }));
        } else {
            finish(&app, &job, "failed", Some("No paired device offers this file any more.".into()), "transfer.failed", json!({ "code": "no_source" }));
        }
        return;
    }
    // 4. Verify the whole file
    set_state(&app, &job.id, job.run, "verifying", None);
    let p2 = part.clone();
    let ok = tokio::task::spawn_blocking(move || -> std::io::Result<String> {
        use sha2::Digest;
        let mut f = std::fs::File::open(&p2)?;
        let mut h = sha2::Sha256::new();
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = f.read(&mut buf)?;
            if n == 0 {
                break;
            }
            h.update(&buf[..n]);
        }
        Ok(emu_core::hex_encode(&h.finalize()))
    })
    .await
    .ok()
    .and_then(|r| r.ok());
    if ok.as_deref() != Some(sha256.as_str()) {
        let _ = std::fs::remove_file(&part);
        let _ = std::fs::remove_file(&side);
        finish(&app, &job, "failed", Some("The finished file did not match; it was deleted.".into()), "transfer.failed", json!({ "code": "verify_failed" }));
        return;
    }
    let _ = std::fs::remove_file(&side);
    progress(&app, &job.id, job.run, size, 0, vec![], true);
    finish(&app, &job, "done", None, "transfer.done", json!({ "sha256": sha256, "partPath": part.to_string_lossy(), "size": size }));
    log::line("info", "a download finished and verified");
}

#[allow(clippy::too_many_arguments)]
async fn worker(app: Arc<App>, job: JobCtx, sha256: String, size: u64, part: PathBuf, dev: String, shared: Arc<Mutex<Shared>>, mut cancel: watch::Receiver<bool>) {
    let lock = || shared.lock().unwrap_or_else(|p| p.into_inner());
    let mut backoff = Duration::from_millis(500);
    let set_active = |on: bool| {
        let mut sh = lock();
        sh.active.retain(|d| *d != dev);
        if on {
            sh.active.push(dev.clone());
        }
    };
    loop {
        if *cancel.borrow() {
            return;
        }
        // Local pause: no bytes move while a game runs here.
        if app.mesh.paused() {
            set_active(false);
            set_state(&app, &job.id, job.run, "paused", Some("Paused while a game is running.".into()));
            if tokio::time::timeout(Duration::from_millis(300), cancel.changed()).await.is_ok() {
                return;
            }
            continue;
        }
        if !app.is_member(&dev) {
            set_active(false);
            return;
        }
        let next = {
            let mut sh = lock();
            if sh.sched.finished() {
                drop(sh);
                set_active(false);
                return;
            }
            sh.sched.take()
        };
        let Some(i) = next else {
            // Others hold the last chunks; one may come back.
            if tokio::time::timeout(Duration::from_millis(200), cancel.changed()).await.is_ok() {
                return;
            }
            continue;
        };
        let (off, len) = chunk_range(size, i);
        let (_, r) = request(&app, &dev, &Req::Get { sha256: sha256.clone(), offset: off, length: len }, len).await;
        match r {
            Fetch::Ok(_) if *cancel.borrow() => return,
            Fetch::Ok(data) if data.len() as u64 == len => {
                let expected = lock().part.chunk_hashes[i].clone();
                if !transfer::check_chunk(&expected, &data) {
                    let mut sh = lock();
                    sh.sched.give_back(i);
                    sh.part.mark_bad(&dev);
                    let _ = save_sidecar(&part, &sh.part);
                    drop(sh);
                    set_active(false);
                    app.log("warn", &format!("device {dev} sent a damaged chunk; it is not used for this download"));
                    return;
                }
                let f = lock().file.clone();
                let wrote = tokio::task::spawn_blocking(move || write_at(&f, off, &data).and_then(|_| f.sync_data())).await.ok().and_then(|r| r.ok());
                if wrote.is_none() {
                    lock().sched.give_back(i);
                    finish(&app, &job, "failed", Some("Cannot write the download (disk full or folder gone?).".into()), "transfer.failed", json!({ "code": "io" }));
                    let _ = cancel_job(&app, &job.id);
                    return;
                }
                let (received, rate, active) = {
                    let mut sh = lock();
                    sh.part.set(i);
                    sh.sched.done(i);
                    sh.received += len;
                    let _ = save_sidecar(&part, &sh.part);
                    sh.active.retain(|d| *d != dev);
                    sh.active.push(dev.clone());
                    sh.waiting_reason = None;
                    let secs = sh.since.elapsed().as_secs_f64().max(0.001);
                    let rate = ((sh.received - sh.since_bytes) as f64 / secs) as u64;
                    if sh.since.elapsed() > Duration::from_secs(5) {
                        sh.since = Instant::now();
                        sh.since_bytes = sh.received;
                    }
                    (sh.received, rate, sh.active.clone())
                };
                set_state(&app, &job.id, job.run, "downloading", None);
                progress(&app, &job.id, job.run, received, rate, active, false);
                backoff = Duration::from_millis(500);
            }
            Fetch::Remote(code) => {
                lock().sched.give_back(i);
                set_active(false);
                match code.as_str() {
                    "paused" => {
                        set_state(&app, &job.id, job.run, "waiting", Some("The other device is running a game.".into()));
                        if tokio::time::timeout(Duration::from_millis(700), cancel.changed()).await.is_ok() {
                            return;
                        }
                    }
                    "busy" => {
                        if tokio::time::timeout(Duration::from_millis(300), cancel.changed()).await.is_ok() {
                            return;
                        }
                    }
                    _ => return, // unknown / not-member: this source no longer has it
                }
            }
            _ => {
                lock().sched.give_back(i);
                set_active(false);
                let idle = lock().active.is_empty();
                if idle {
                    set_state(&app, &job.id, job.run, "waiting", Some("Waiting for a device that has this file.".into()));
                }
                if tokio::time::timeout(backoff, cancel.changed()).await.is_ok() {
                    return;
                }
                backoff = (backoff * 2).min(Duration::from_secs(10));
            }
        }
    }
}

fn cancel_job(app: &App, job_id: &str) -> Option<()> {
    let m = app.mesh.lock();
    let j = m.jobs.get(job_id)?;
    let _ = j.cancel.send(true);
    Some(())
}

#[cfg(test)]
mod part_path_tests {
    use super::*;

    #[test]
    fn part_path_is_checked_on_canonical_forms() {
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("real");
        std::fs::create_dir_all(real.join("snes")).unwrap();
        // roots are stored canonical (`\\?\C:\...` on Windows), Node sends the plain path
        let roots = vec![std::fs::canonicalize(&real).unwrap()];
        assert!(part_path_ok(&roots, &real.join("snes").join("a.sfc.part")));
        // a folder that does not exist yet is judged by its nearest existing parent
        assert!(part_path_ok(&roots, &real.join("new").join("deeper").join("a.sfc.part")));
        // not a .part, no roots, outside the root, a sibling that merely shares the prefix, `..` escapes
        assert!(!part_path_ok(&roots, &real.join("snes").join("a.sfc")));
        assert!(!part_path_ok(&[], &real.join("a.part")));
        assert!(!part_path_ok(&roots, &tmp.path().join("other").join("a.part")));
        std::fs::create_dir_all(tmp.path().join("real-evil")).unwrap();
        assert!(!part_path_ok(&roots, &tmp.path().join("real-evil").join("a.part")));
        assert!(!part_path_ok(&roots, &real.join("..").join("other").join("a.part")));
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_root_works_but_a_link_out_of_the_root_does_not() {
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("real");
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&real).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let roots = vec![std::fs::canonicalize(&real).unwrap()];
        assert!(part_path_ok(&roots, &link.join("a.part")), "a path through a symlinked root folder");
        std::os::unix::fs::symlink(&outside, real.join("escape")).unwrap();
        assert!(!part_path_ok(&roots, &real.join("escape").join("a.part")), "a folder inside the root that links outside it");
        std::os::unix::fs::symlink(outside.join("x"), real.join("b.part")).unwrap();
        assert!(!part_path_ok(&roots, &real.join("b.part")), "the .part itself is a symlink");
    }
}
