//! S7 private vault: `prod.keys`, `title.keys` and firmware archives kept encrypted in `<configDir>/vault/` and sent
//! only to current members over `emumenu/vault/1`, each item sealed to the receiving device's X25519 `boxPub` (taken
//! from the signed group record of the authenticated peer, never from anything the peer says).
//!
//! Files: `vault/index.json` (entries: names, sizes, sha256; never a key value), `vault/<id>.emv` (EMV1 at rest under
//! the vault key, which lives in the S5 secrets file and is made on first use), `vault/settings.json`
//! (`askBeforeSending`, default off), `vault/push.json` (members already known / still to be sent keys),
//! `vault/tmp/` (plain exports for Node to install; Node deletes them), `vault/.add-*` / `.recv-*` (in progress).
//!
//! Sending policy (owner answer 2026-12-11): a member may request any entry; when this device first learns of a newly
//! added member it sends it the keys entries it holds (not firmware) by itself. Every send is announced on both
//! devices (`vault.sent` here, `vault.received` there). With "Ask me before sending keys" on, every send waits for
//! `vault.answer` (`vault.ask` event, 2 min, then refused).
//!
//! vault/1 (one request per bi stream, the dialer speaks first; frames are length-prefixed JSON, see
//! `emu_core::vault::VaultMsg`; raw EMV1 bytes follow `send` / `accept`):
//! `list` -> `offer`; `get` -> [`wait`] -> `send` + sealed bytes -> `done` from the receiver; `push` (holder dials)
//! -> `accept` + sealed bytes -> `done` | `have` | `error`. Non-members never get here (closed 403 in net.rs), and
//! membership is checked again per request and per chunk sent.
//!
//! Lock order: the vault lock is a leaf (never take `App.st` or `Mesh.inner` while holding it).

use crate::app::{wall_ms, App, CallError};
use crate::mesh::{self, clean_abs, CONNECT_TIMEOUT};
use crate::net::{ALPN_VAULT, CLOSE_DONE, CLOSE_NOT_MEMBER};
use crate::{files, log};
use emu_core::identity;
use emu_core::vault::{self as ev, EntryView, Opener, Sealer, VaultEntry, VaultIndex, VaultMsg, VaultOffer};
use emu_core::{b32, wire};
use iroh::endpoint::{Connection, RecvStream, SendStream, VarInt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Digest;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, Notify};
use zeroize::Zeroizing;

const ASK_TIMEOUT: Duration = Duration::from_secs(120);
const FRAME_TIMEOUT: Duration = Duration::from_secs(30);
const CHUNK_TIMEOUT: Duration = Duration::from_secs(60);
const PUSH_RETRY: Duration = Duration::from_secs(30);
const MAX_SENDING: usize = 2;
const MAX_JOBS: usize = 2;

fn err(code: &'static str, message: impl Into<String>) -> CallError {
    CallError { code, message: message.into() }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultSettings {
    #[serde(default)]
    pub ask_before_sending: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PushState {
    /// Members this device already knew (None = not in a group yet; set from the members at the first look).
    #[serde(default)]
    known: Option<Vec<String>>,
    /// Newly added members that still get this device's keys.
    #[serde(default)]
    pending: Vec<String>,
}

struct Ask {
    device_id: String,
    name: String,
    entry: EntryView,
    auto: bool,
    at: u64,
    tx: Option<oneshot::Sender<bool>>,
}

struct Job {
    device_id: String,
    entry_id: String,
    state: &'static str,
    received: u64,
    size: u64,
    message: Option<String>,
    code: Option<String>,
    last_emit: Instant,
}

impl Job {
    fn view(&self, id: &str) -> Value {
        json!({ "jobId": id, "deviceId": self.device_id, "entryId": self.entry_id, "state": self.state,
                "received": self.received, "size": self.size, "message": self.message, "code": self.code })
    }
    fn terminal(&self) -> bool {
        matches!(self.state, "done" | "failed")
    }
}

pub struct VaultState {
    index: VaultIndex,
    settings: VaultSettings,
    push: PushState,
    asks: HashMap<String, Ask>,
    jobs: HashMap<String, Job>,
    sending: usize,
    receiving: HashSet<String>,
    pushing: HashSet<String>,
    retry_at: HashMap<String, Instant>,
    /// Bumped by a wipe, so transfers that started before it do not write into the new, empty vault.
    epoch: u64,
}

pub struct Vault {
    pub dir: PathBuf,
    inner: Mutex<VaultState>,
    pub wake: Notify,
}

impl Vault {
    pub fn open(config_dir: &Path) -> Vault {
        let dir = config_dir.join("vault");
        let index = match std::fs::read(dir.join("index.json")) {
            Ok(raw) => match VaultIndex::parse(&raw) {
                Ok(ix) => ix,
                Err(e) => {
                    let bad = dir.join(format!("index.json.bad-{}", wall_ms()));
                    let _ = std::fs::rename(dir.join("index.json"), &bad);
                    log::line("error", &format!("vault index could not be used ({e}); moved aside"));
                    VaultIndex::default()
                }
            },
            Err(_) => VaultIndex::default(),
        };
        // Leftovers of an earlier run: half-written sealed files, and plain exports Node did not delete (never keep
        // plain keys lying around).
        for d in [dir.clone(), dir.join("tmp")] {
            if let Ok(rd) = std::fs::read_dir(&d) {
                for e in rd.flatten() {
                    let n = e.file_name().to_string_lossy().to_string();
                    let stale = d != dir || ((n.starts_with(".add-") || n.starts_with(".recv-")) && n.ends_with(".part"));
                    if stale && e.file_type().is_ok_and(|t| t.is_file() || t.is_symlink()) {
                        let _ = std::fs::remove_file(e.path());
                    }
                }
            }
        }
        let settings = files::read_json::<VaultSettings>(&dir.join("settings.json")).unwrap_or_default();
        let push = files::read_json::<PushState>(&dir.join("push.json")).unwrap_or_default();
        Vault {
            dir,
            inner: Mutex::new(VaultState {
                index,
                settings,
                push,
                asks: HashMap::new(),
                jobs: HashMap::new(),
                sending: 0,
                receiving: HashSet::new(),
                pushing: HashSet::new(),
                retry_at: HashMap::new(),
                epoch: 0,
            }),
            wake: Notify::new(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, VaultState> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn save_index(&self, ix: &VaultIndex) -> Result<(), CallError> {
        let b = ix.encode()?;
        identity::ensure_private_dir(&self.dir)?;
        identity::write_private_file(&self.dir.join("index.json"), &b)?;
        Ok(())
    }

    fn save_push(&self, p: &PushState) {
        let _ = files::write_json(&self.dir.join("push.json"), &serde_json::to_value(p).unwrap_or(Value::Null));
    }

    fn tmp_dir(&self) -> PathBuf {
        self.dir.join("tmp")
    }

    /// Group left: delete `<configDir>/vault/` (sealed copies, index, settings, exports) and forget pending work.
    pub fn wipe(&self) {
        let asks: Vec<Ask> = {
            let mut v = self.lock();
            v.index = VaultIndex::default();
            v.settings = VaultSettings::default();
            v.push = PushState::default();
            v.retry_at.clear();
            v.epoch += 1;
            v.asks.drain().map(|(_, a)| a).collect()
        };
        for mut a in asks {
            if let Some(tx) = a.tx.take() {
                let _ = tx.send(false);
            }
        }
        match std::fs::remove_dir_all(&self.dir) {
            Ok(()) => {
                log::line("info", "this device left its group: the keys vault was emptied");
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                log::line("warn", &format!("could not empty the keys vault: {}", e.kind()));
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Helpers

/// The vault key, created on first use and saved in the S5 secrets file (wrapped like the rest when a wrap key is set).
fn vault_key(app: &App, create: bool) -> Result<Zeroizing<[u8; 32]>, CallError> {
    let mut st = app.lock();
    let id = st.identity.clone().ok_or_else(|| err("locked", "device secrets are locked"))?;
    if let Some(k) = id.vault_key() {
        return Ok(Zeroizing::new(*k));
    }
    if !create {
        return Err(err("vault_key_missing", "the vault key is missing from this device's secrets file"));
    }
    let k = Zeroizing::new(emu_core::random_array::<32>());
    let new = id.with_vault_key(&k);
    identity::save(&app.identity_dir, &new, app.wrap_key.as_deref())?;
    st.identity = Some(Arc::new(new));
    log::line("info", "created the keys vault key");
    Ok(k)
}

/// The group record of `dev` if both it and this device are current members.
fn member(app: &App, dev: &str) -> Option<emu_core::group::DeviceRecord> {
    let snap = mesh::group_snap(app)?;
    if dev == snap.me {
        return None;
    }
    snap.members.into_iter().find(|r| r.device_id == dev)
}

fn name_of(app: &App, dev: &str) -> String {
    member(app, dev).map(|r| r.name).unwrap_or_else(|| "a device".into())
}

fn private_create(path: &Path) -> std::io::Result<std::fs::File> {
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o.open(path)
}

fn rand_hex(n: usize) -> String {
    let mut b = vec![0u8; n];
    emu_core::random_bytes(&mut b);
    emu_core::hex_encode(&b)
}

fn job_set(app: &App, job_id: &str, state: &'static str, received: Option<u64>, size: Option<u64>, failure: Option<(&str, String)>, force: bool) {
    let view = {
        let mut v = app.vault.lock();
        let Some(j) = v.jobs.get_mut(job_id) else { return };
        if j.terminal() {
            return;
        }
        let changed = j.state != state;
        j.state = state;
        if let Some(r) = received {
            j.received = r;
        }
        if let Some(s) = size {
            j.size = s;
        }
        if let Some((c, m)) = &failure {
            j.code = Some(c.to_string());
            j.message = Some(m.clone());
        }
        if !force && !changed && j.last_emit.elapsed() < Duration::from_millis(300) {
            return;
        }
        j.last_emit = Instant::now();
        j.view(job_id)
    };
    app.emit("vault.progress", view);
}

/// Plain-language message for a failure code.
fn message_for(code: &str) -> &'static str {
    match code {
        "denied" => "The other device did not allow sending its keys.",
        "timeout" => "Nobody answered on the other device.",
        "busy" => "The other device is busy; try again in a moment.",
        "unknown" => "The other device no longer has that item.",
        "not-member" => "That device is not one of your devices.",
        "offline" => "The other device is not reachable right now.",
        "bad" => "The item arrived damaged and was not kept.",
        "io" => "The item could not be saved on this device.",
        _ => "The transfer did not finish.",
    }
}

async fn read_frame(recv: &mut RecvStream, t: Duration) -> Option<VaultMsg> {
    let fut = async {
        let mut h = [0u8; 4];
        recv.read_exact(&mut h).await.ok()?;
        let n = wire::payload_len(h).ok()?;
        let mut buf = vec![0u8; n];
        recv.read_exact(&mut buf).await.ok()?;
        wire::decode_json::<VaultMsg>(&buf).ok()
    };
    tokio::time::timeout(t, fut).await.ok().flatten()
}

async fn write_frame(send: &mut SendStream, m: &VaultMsg) -> bool {
    match wire::encode_json(m) {
        Ok(b) => tokio::time::timeout(FRAME_TIMEOUT, send.write_all(&b)).await.is_ok_and(|r| r.is_ok()),
        Err(_) => false,
    }
}

fn not_member_close(conn: &Connection) -> bool {
    matches!(conn.close_reason(), Some(iroh::endpoint::ConnectionError::ApplicationClosed(c)) if c.error_code == VarInt::from_u32(CLOSE_NOT_MEMBER))
}

async fn connect(app: &App, dev: &str) -> Result<Connection, &'static str> {
    let ep = app.lock().endpoint.clone().ok_or("offline")?;
    let addr = mesh::endpoint_addr(app, dev).ok_or("not-member")?;
    match tokio::time::timeout(CONNECT_TIMEOUT, ep.connect(addr, ALPN_VAULT)).await {
        Ok(Ok(c)) => Ok(c),
        _ => Err("offline"),
    }
}

/// Run `f` (blocking file work) without stalling the runtime's other tasks.
fn blocking<T>(f: impl FnOnce() -> T) -> T {
    tokio::task::block_in_place(f)
}

// ---------------------------------------------------------------------------------------------------------------------
// Control methods

pub fn handles(method: &str) -> bool {
    method.starts_with("vault.")
}

pub fn call(app: &Arc<App>, method: &str, p: &Value) -> Result<Value, CallError> {
    let s = |k: &str| p.get(k).and_then(|v| v.as_str());
    let vault = &app.vault;
    match method {
        "vault.list" => Ok(serde_json::to_value(vault.lock().index.views()).unwrap_or(Value::Null)),
        "vault.settings" => {
            let mut v = vault.lock();
            if let Some(a) = p.get("askBeforeSending") {
                v.settings.ask_before_sending = a.as_bool().ok_or_else(|| err("bad_request", "askBeforeSending must be true or false"))?;
                files::write_json(&vault.dir.join("settings.json"), &serde_json::to_value(&v.settings).unwrap_or(Value::Null)).map_err(|e| err("io", e))?;
            }
            Ok(serde_json::to_value(&v.settings).unwrap_or(Value::Null))
        }
        "vault.add" => {
            let kind = s("type").filter(|t| ev::TYPES.contains(t)).ok_or_else(|| err("bad_request", "type must be prod.keys, title.keys or firmware"))?.to_string();
            let label = s("label").map(str::trim).filter(|l| ev::valid_label(l)).ok_or_else(|| err("bad_request", "label must be 1..80 characters"))?.to_string();
            let version = match p.get("version") {
                None | Some(Value::Null) => None,
                Some(Value::String(v)) if ev::valid_version(v.trim()) => Some(v.trim().to_string()),
                _ => return Err(err("bad_request", "version must be 1..32 of letters, digits, '.', '+', '-', '_' or spaces")),
            };
            let path = s("absPath").and_then(clean_abs).ok_or_else(|| err("bad_request", "absPath must be an absolute path"))?;
            blocking(|| add(app, &kind, &label, version, &path))
        }
        "vault.remove" => {
            let id = s("entryId").filter(|i| ev::is_entry_id(i)).ok_or_else(|| err("bad_request", "entryId required"))?;
            let mut v = vault.lock();
            let Some(pos) = v.index.entries.iter().position(|e| e.id == id) else { return Err(err("not_found", "no such vault entry")) };
            let mut ix = v.index.clone();
            let e = ix.entries.remove(pos);
            vault.save_index(&ix)?;
            v.index = ix;
            drop(v);
            let _ = std::fs::remove_file(vault.dir.join(&e.file));
            app.emit("vault.changed", json!({ "entries": vault.lock().index.views() }));
            Ok(json!({ "ok": true }))
        }
        "vault.export" => {
            let id = s("entryId").filter(|i| ev::is_entry_id(i)).ok_or_else(|| err("bad_request", "entryId required"))?.to_string();
            let dest = s("destAbs").and_then(clean_abs).ok_or_else(|| err("bad_request", "destAbs must be an absolute path"))?;
            blocking(|| export(app, &id, &dest))
        }
        "vault.remoteList" => {
            let dev = s("deviceId").ok_or_else(|| err("bad_request", "deviceId required"))?.to_string();
            if member(app, &dev).is_none() {
                return Err(err("not_member", "that device is not one of your devices"));
            }
            let app2 = app.clone();
            let entries = blocking(|| tokio::runtime::Handle::current().block_on(remote_list(&app2, &dev)))
                .map_err(|code| err(if code == "not-member" { "not_member" } else { "offline" }, message_for(code)))?;
            Ok(serde_json::to_value(VaultOffer { device_id: dev, entries }).unwrap_or(Value::Null))
        }
        "vault.request" => {
            let dev = s("deviceId").ok_or_else(|| err("bad_request", "deviceId required"))?.to_string();
            let entry_id = s("entryId").filter(|i| ev::is_entry_id(i)).ok_or_else(|| err("bad_request", "entryId required"))?.to_string();
            if member(app, &dev).is_none() {
                return Err(err("not_member", "that device is not one of your devices"));
            }
            let job_id = rand_hex(8);
            {
                let mut v = vault.lock();
                if v.jobs.values().any(|j| !j.terminal() && j.device_id == dev && j.entry_id == entry_id) {
                    return Err(err("busy", "that item is already on its way"));
                }
                if v.jobs.values().filter(|j| !j.terminal()).count() >= MAX_JOBS {
                    return Err(err("busy", "two vault transfers are already running"));
                }
                v.jobs.retain(|_, j| !j.terminal() || j.last_emit.elapsed() < Duration::from_secs(600));
                v.jobs.insert(job_id.clone(), Job { device_id: dev.clone(), entry_id: entry_id.clone(), state: "connecting", received: 0, size: 0, message: None, code: None, last_emit: Instant::now() });
            }
            tokio::spawn(run_request(app.clone(), job_id.clone(), dev, entry_id));
            Ok(json!({ "jobId": job_id }))
        }
        "vault.jobs" => {
            let v = vault.lock();
            let mut out: Vec<Value> = v.jobs.iter().map(|(id, j)| j.view(id)).collect();
            out.sort_by(|a, b| a["jobId"].as_str().cmp(&b["jobId"].as_str()));
            Ok(Value::Array(out))
        }
        "vault.answer" => {
            let rid = s("requestId").ok_or_else(|| err("bad_request", "requestId required"))?;
            let allow = p.get("allow").and_then(|v| v.as_bool()).ok_or_else(|| err("bad_request", "allow must be true or false"))?;
            let tx = vault.lock().asks.get_mut(rid).and_then(|a| a.tx.take()).ok_or_else(|| err("not_found", "no such question (it may have timed out)"))?;
            let _ = tx.send(allow);
            Ok(json!({ "ok": true }))
        }
        "vault.asks" => {
            let v = vault.lock();
            let out: Vec<Value> = v.asks.iter().filter(|(_, a)| a.tx.is_some()).map(|(id, a)| ask_view(id, a)).collect();
            Ok(Value::Array(out))
        }
        _ => Err(err("unknown_method", format!("unknown method {method}"))),
    }
}

fn ask_view(id: &str, a: &Ask) -> Value {
    json!({ "requestId": id, "deviceId": a.device_id, "name": a.name, "entry": a.entry, "auto": a.auto, "at": a.at })
}

/// `vault.add`: read the plain file once, seal it at rest, add it to the index (same type + content = the existing
/// entry). Never logs or returns content.
fn add(app: &App, kind: &str, label: &str, version: Option<String>, path: &Path) -> Result<Value, CallError> {
    let vault = &app.vault;
    let meta = std::fs::metadata(path).map_err(|e| err("not_found", format!("cannot read the file: {}", e.kind())))?;
    if !meta.is_file() {
        return Err(err("bad_request", "absPath must be a file"));
    }
    if meta.len() > ev::max_size_for(kind) {
        return Err(err("limit", if kind == "firmware" { "firmware archives over 4 GiB are not accepted" } else { "a keys file is at most 1 MiB" }));
    }
    let vk = vault_key(app, true)?;
    let epoch = vault.lock().epoch;
    identity::ensure_private_dir(&vault.dir)?;
    let tmp = vault.dir.join(format!(".add-{}.part", rand_hex(6)));
    let res = (|| -> Result<[u8; 32], CallError> {
        let mut src = std::io::BufReader::new(std::fs::File::open(path).map_err(|e| err("io", format!("cannot read the file: {}", e.kind())))?);
        let mut out = std::io::BufWriter::new(private_create(&tmp).map_err(|e| err("io", format!("cannot write the vault: {}", e.kind())))?);
        let sha = ev::seal_stream(Sealer::rest(&vk, meta.len())?, &mut src, &mut out).map_err(|e| err("changed", format!("the file changed while it was read ({})", e.code())))?;
        let f = out.into_inner().map_err(|e| err("io", format!("cannot write the vault: {}", e.error().kind())))?;
        f.sync_all().map_err(|e| err("io", format!("cannot write the vault: {}", e.kind())))?;
        Ok(sha)
    })();
    let sha = match res {
        Ok(s) => emu_core::hex_encode(&s),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
    };
    let mut v = vault.lock();
    if v.epoch != epoch {
        let _ = std::fs::remove_file(&tmp);
        return Err(err("cancelled", "the vault was emptied meanwhile"));
    }
    if let Some(e) = v.index.find_same(kind, &sha) {
        let _ = std::fs::remove_file(&tmp);
        let mut out = serde_json::to_value(e.view()).unwrap_or(Value::Null);
        out["existing"] = json!(true);
        return Ok(out);
    }
    if v.index.entries.len() >= ev::MAX_ENTRIES {
        let _ = std::fs::remove_file(&tmp);
        return Err(err("limit", "the vault is full"));
    }
    let id = ev::new_entry_id();
    let entry = VaultEntry { file: format!("{id}.emv"), id, kind: kind.into(), label: label.into(), version, size: meta.len(), sha256: sha, added_at: wall_ms(), from: "local".into() };
    let mut ix = v.index.clone();
    ix.entries.push(entry.clone());
    if let Err(e) = std::fs::rename(&tmp, vault.dir.join(&entry.file)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err("io", format!("cannot write the vault: {}", e.kind())));
    }
    if let Err(e) = vault.save_index(&ix) {
        let _ = std::fs::remove_file(vault.dir.join(&entry.file));
        return Err(e);
    }
    v.index = ix;
    let entries = v.index.views();
    drop(v);
    log::line("info", &format!("added a {kind} item to the keys vault"));
    app.emit("vault.changed", json!({ "entries": entries }));
    vault.wake.notify_one();
    Ok(serde_json::to_value(entry.view()).unwrap_or(Value::Null))
}

/// `vault.export`: write the plain content, mode 0600, to `destAbs`, which must be directly inside `vault/tmp/` and
/// must not exist yet. Checked against the entry's sha256 before it is put in place.
fn export(app: &App, id: &str, dest: &Path) -> Result<Value, CallError> {
    let vault = &app.vault;
    let entry = vault.lock().index.get(id).cloned().ok_or_else(|| err("not_found", "no such vault entry"))?;
    let tmpdir = vault.tmp_dir();
    identity::ensure_private_dir(&tmpdir)?;
    let real_tmp = std::fs::canonicalize(&tmpdir).map_err(|e| err("io", format!("vault tmp: {}", e.kind())))?;
    let parent_ok = dest.parent().and_then(|p| std::fs::canonicalize(p).ok()).is_some_and(|p| p == real_tmp);
    let name = dest.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if !parent_ok || name.is_empty() || name.starts_with('.') {
        return Err(err("bad_path", "destAbs must be a file directly inside <configDir>/vault/tmp/"));
    }
    if std::fs::symlink_metadata(dest).is_ok() {
        return Err(err("exists", "destAbs already exists"));
    }
    let vk = vault_key(app, false)?;
    let part = real_tmp.join(format!(".{}.part", rand_hex(6)));
    let res = (|| -> Result<(), CallError> {
        let mut src = std::io::BufReader::new(std::fs::File::open(vault.dir.join(&entry.file)).map_err(|e| err("io", format!("vault item missing: {}", e.kind())))?);
        let (f8, hj) = ev::read_prelude(&mut src)?;
        let opener = Opener::rest(&vk, &f8, &hj)?;
        let mut out = std::io::BufWriter::new(private_create(&part).map_err(|e| err("io", format!("cannot write: {}", e.kind())))?);
        let (sha, size) = ev::open_stream(opener, &mut src, &mut out).map_err(|_| err("damaged", "the stored copy is damaged"))?;
        let f = out.into_inner().map_err(|e| err("io", format!("cannot write: {}", e.error().kind())))?;
        f.sync_all().map_err(|e| err("io", format!("cannot write: {}", e.kind())))?;
        if emu_core::hex_encode(&sha) != entry.sha256 || size != entry.size {
            return Err(err("damaged", "the stored copy does not match its index entry"));
        }
        std::fs::rename(&part, real_tmp.join(name)).map_err(|e| err("io", format!("cannot write: {}", e.kind())))
    })();
    if let Err(e) = res {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    Ok(json!({ "path": real_tmp.join(name).to_string_lossy(), "size": entry.size, "sha256": entry.sha256, "type": entry.kind }))
}

// ---------------------------------------------------------------------------------------------------------------------
// Asking the owner

/// With "Ask me before sending keys" on: ask (event `vault.ask`) and wait up to 2 min. Ok = send.
async fn approve(app: &App, dev: &str, entry: &EntryView, auto: bool) -> Result<(), &'static str> {
    if !app.vault.lock().settings.ask_before_sending {
        return Ok(());
    }
    let (tx, rx) = oneshot::channel();
    let rid = rand_hex(8);
    let ask = Ask { device_id: dev.into(), name: name_of(app, dev), entry: entry.clone(), auto, at: wall_ms(), tx: Some(tx) };
    let view = ask_view(&rid, &ask);
    app.vault.lock().asks.insert(rid.clone(), ask);
    app.emit("vault.ask", view);
    let outcome = match tokio::time::timeout(ASK_TIMEOUT, rx).await {
        Ok(Ok(true)) => "allowed",
        Ok(Ok(false)) => "denied",
        Ok(Err(_)) => "denied", // vault wiped
        Err(_) => "timeout",
    };
    app.vault.lock().asks.remove(&rid);
    app.emit("vault.askClosed", json!({ "requestId": rid, "outcome": outcome }));
    match outcome {
        "allowed" => Ok(()),
        "timeout" => Err("timeout"),
        _ => Err("denied"),
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Streaming (one entry, sealed to the receiver)

struct SendSlot<'a>(&'a App);
impl Drop for SendSlot<'_> {
    fn drop(&mut self) {
        let mut v = self.0.vault.lock();
        v.sending = v.sending.saturating_sub(1);
    }
}
fn take_send_slot(app: &App) -> Option<SendSlot<'_>> {
    let mut v = app.vault.lock();
    if v.sending >= MAX_SENDING {
        return None;
    }
    v.sending += 1;
    Some(SendSlot(app))
}

/// Re-seal the at-rest file of `entry` to member `to` and write it to `send` (then finish the stream).
async fn send_sealed(app: &App, send: &mut SendStream, entry: &VaultEntry, to: &str) -> Result<(), &'static str> {
    let rec = member(app, to).ok_or("not-member")?;
    let box_pub = b32::decode_fixed::<32>(&rec.box_pub).map_err(|_| "not-member")?;
    let me = app.device_id();
    let vk = vault_key(app, false).map_err(|_| "unknown")?;
    let mut f = std::io::BufReader::new(std::fs::File::open(app.vault.dir.join(&entry.file)).map_err(|_| "unknown")?);
    let (f8, hj) = ev::read_prelude(&mut f).map_err(|_| "unknown")?;
    let mut op = Opener::rest(&vk, &f8, &hj).map_err(|_| "unknown")?;
    if op.size() != entry.size {
        return Err("unknown");
    }
    let mut se = Sealer::sealed(&box_pub, &me, entry.size).map_err(|_| "not-member")?;
    if tokio::time::timeout(CHUNK_TIMEOUT, send.write_all(se.prelude())).await.map_or(true, |r| r.is_err()) {
        return Err("offline");
    }
    let mut buf = vec![0u8; ev::CHUNK + ev::TAG];
    while let Some(n) = op.next_ct_len() {
        if !app.is_member(to) {
            return Err("not-member");
        }
        f.read_exact(&mut buf[..n]).map_err(|_| "unknown")?;
        let plain = op.open_next(&buf[..n]).map_err(|_| {
            log::line("warn", "a stored vault item failed its integrity check; it was not sent");
            "unknown"
        })?;
        let ct = se.seal_next(&plain).map_err(|_| "unknown")?;
        drop(plain);
        if tokio::time::timeout(CHUNK_TIMEOUT, send.write_all(&ct)).await.map_or(true, |r| r.is_err()) {
            return Err("offline");
        }
    }
    let _ = send.finish();
    Ok(())
}

struct RecvGuard<'a>(&'a App, String);
impl Drop for RecvGuard<'_> {
    fn drop(&mut self) {
        self.0.vault.lock().receiving.remove(&self.1);
    }
}

/// Read a sealed stream for `entry` from member `from`, re-seal it at rest, check its sha256, add it to the index.
/// Returns the local entry and whether it was already there.
async fn recv_sealed(app: &App, recv: &mut RecvStream, entry: &EntryView, from: &str, job: Option<&str>) -> Result<(EntryView, bool), &'static str> {
    let id = app.lock().identity.clone().ok_or("io")?;
    let box_secret = id.box_secret();
    let epoch = app.vault.lock().epoch;
    let mut f8 = [0u8; 8];
    tokio::time::timeout(CHUNK_TIMEOUT, recv.read_exact(&mut f8)).await.map_err(|_| "offline")?.map_err(|_| "offline")?;
    let hl = ev::header_len(&f8).map_err(|_| "bad")?;
    let mut hj = vec![0u8; hl];
    tokio::time::timeout(CHUNK_TIMEOUT, recv.read_exact(&mut hj)).await.map_err(|_| "offline")?.map_err(|_| "offline")?;
    let mut op = Opener::sealed(&box_secret, from, &f8, &hj).map_err(|_| "bad")?;
    drop(box_secret);
    if op.size() != entry.size || entry.size > ev::max_size_for(&entry.kind) {
        return Err("bad");
    }
    let vk = vault_key(app, true).map_err(|_| "io")?;
    let mut se = Sealer::rest(&vk, entry.size).map_err(|_| "bad")?;
    identity::ensure_private_dir(&app.vault.dir).map_err(|_| "io")?;
    let tmp = app.vault.dir.join(format!(".recv-{}.part", rand_hex(6)));
    let res: Result<String, &'static str> = async {
        let mut out = std::io::BufWriter::new(private_create(&tmp).map_err(|_| "io")?);
        out.write_all(se.prelude()).map_err(|_| "io")?;
        let mut h = sha2::Sha256::new();
        let mut buf = vec![0u8; ev::CHUNK + ev::TAG];
        let mut got = 0u64;
        while let Some(n) = op.next_ct_len() {
            tokio::time::timeout(CHUNK_TIMEOUT, recv.read_exact(&mut buf[..n])).await.map_err(|_| "offline")?.map_err(|_| "offline")?;
            let plain = op.open_next(&buf[..n]).map_err(|_| "bad")?;
            h.update(&plain[..]);
            let ct = se.seal_next(&plain).map_err(|_| "bad")?;
            drop(plain);
            out.write_all(&ct).map_err(|_| "io")?;
            got += (n - ev::TAG) as u64;
            if let Some(j) = job {
                job_set(app, j, "receiving", Some(got), Some(entry.size), None, false);
            }
        }
        // Nothing may follow the last chunk.
        let mut extra = [0u8; 1];
        match tokio::time::timeout(Duration::from_secs(10), recv.read(&mut extra)).await {
            Ok(Ok(None)) => {}
            _ => return Err("bad"),
        }
        let f = out.into_inner().map_err(|_| "io")?;
        f.sync_all().map_err(|_| "io")?;
        Ok(emu_core::hex_encode(&h.finalize()))
    }
    .await;
    let sha = match res {
        Ok(s) if s == entry.sha256 => s,
        Ok(_) => {
            let _ = std::fs::remove_file(&tmp);
            return Err("bad");
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
    };
    let vault = &app.vault;
    let mut v = vault.lock();
    if v.epoch != epoch {
        let _ = std::fs::remove_file(&tmp);
        return Err("io");
    }
    if let Some(e) = v.index.find_same(&entry.kind, &sha) {
        let _ = std::fs::remove_file(&tmp);
        return Ok((e.view(), true));
    }
    if v.index.entries.len() >= ev::MAX_ENTRIES {
        let _ = std::fs::remove_file(&tmp);
        return Err("io");
    }
    let nid = ev::new_entry_id();
    let local = VaultEntry {
        file: format!("{nid}.emv"),
        id: nid,
        kind: entry.kind.clone(),
        label: entry.label.clone(),
        version: entry.version.clone(),
        size: entry.size,
        sha256: sha,
        added_at: wall_ms(),
        from: from.to_string(),
    };
    let mut ix = v.index.clone();
    ix.entries.push(local.clone());
    if std::fs::rename(&tmp, vault.dir.join(&local.file)).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err("io");
    }
    if vault.save_index(&ix).is_err() {
        let _ = std::fs::remove_file(vault.dir.join(&local.file));
        return Err("io");
    }
    v.index = ix;
    let entries = v.index.views();
    drop(v);
    app.emit("vault.changed", json!({ "entries": entries }));
    Ok((local.view(), false))
}

fn emit_sent(app: &App, entry: &VaultEntry, to: &str, auto: bool) {
    log::line("info", &format!("sent a {} item from the keys vault to {to}", entry.kind));
    app.emit("vault.sent", json!({ "entryId": entry.id, "type": entry.kind, "label": entry.label, "to": to, "toName": name_of(app, to), "at": wall_ms(), "auto": auto }));
}

fn emit_received(app: &App, local: &EntryView, from: &str, existing: bool, auto: bool, job: Option<&str>) {
    log::line("info", &format!("received a {} item for the keys vault from {from}", local.kind));
    app.emit("vault.received", json!({ "entryId": local.id, "type": local.kind, "label": local.label, "entry": local, "from": from,
        "fromName": name_of(app, from), "at": wall_ms(), "auto": auto, "existing": existing, "jobId": job }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Serving vault/1 (the accepted side; net.rs only hands over members)

pub async fn serve_conn(app: Arc<App>, conn: Connection, remote: String) {
    loop {
        let Ok((send, recv)) = conn.accept_bi().await else { break };
        if !app.is_member(&remote) {
            conn.close(VarInt::from_u32(CLOSE_NOT_MEMBER), b"not a member");
            break;
        }
        tokio::spawn(serve_req(app.clone(), send, recv, remote.clone()));
    }
}

async fn finish_and_wait(send: &mut SendStream) {
    let _ = send.finish();
    let _ = tokio::time::timeout(Duration::from_secs(5), send.stopped()).await;
}

async fn serve_req(app: Arc<App>, mut send: SendStream, mut recv: RecvStream, remote: String) {
    let Some(req) = read_frame(&mut recv, Duration::from_secs(10)).await else { return };
    let e = |c: &str| VaultMsg::Error { code: c.into() };
    match req {
        VaultMsg::List => {
            let entries = app.vault.lock().index.views();
            write_frame(&mut send, &VaultMsg::Offer { entries }).await;
            finish_and_wait(&mut send).await;
        }
        VaultMsg::Get { entry_id } => {
            let entry = app.vault.lock().index.get(&entry_id).cloned();
            let Some(entry) = entry else {
                write_frame(&mut send, &e("unknown")).await;
                finish_and_wait(&mut send).await;
                return;
            };
            if app.vault.lock().settings.ask_before_sending && !write_frame(&mut send, &VaultMsg::Wait).await {
                return;
            }
            if let Err(code) = approve(&app, &remote, &entry.view(), false).await {
                write_frame(&mut send, &e(code)).await;
                finish_and_wait(&mut send).await;
                return;
            }
            let Some(_slot) = take_send_slot(&app) else {
                write_frame(&mut send, &e("busy")).await;
                finish_and_wait(&mut send).await;
                return;
            };
            if !app.is_member(&remote) || !write_frame(&mut send, &VaultMsg::Send { entry: entry.view() }).await {
                return;
            }
            if send_sealed(&app, &mut send, &entry, &remote).await.is_err() {
                let _ = send.reset(VarInt::from_u32(1));
                return;
            }
            if matches!(read_frame(&mut recv, FRAME_TIMEOUT).await, Some(VaultMsg::Done)) {
                emit_sent(&app, &entry, &remote, false);
            }
        }
        VaultMsg::Push { entry } => {
            // A member sends us keys by itself (we were just added). Keys only; firmware is always requested.
            if entry.validate().is_err() || entry.kind == "firmware" {
                write_frame(&mut send, &e("bad")).await;
                finish_and_wait(&mut send).await;
                return;
            }
            if app.vault.lock().index.find_same(&entry.kind, &entry.sha256).is_some() {
                write_frame(&mut send, &VaultMsg::Have).await;
                finish_and_wait(&mut send).await;
                return;
            }
            let fresh = app.vault.lock().receiving.insert(entry.sha256.clone());
            if !fresh {
                write_frame(&mut send, &e("busy")).await;
                finish_and_wait(&mut send).await;
                return;
            }
            let _g = RecvGuard(&app, entry.sha256.clone());
            if !write_frame(&mut send, &VaultMsg::Accept).await {
                return;
            }
            match recv_sealed(&app, &mut recv, &entry, &remote, None).await {
                Ok((local, existing)) => {
                    write_frame(&mut send, &VaultMsg::Done).await;
                    finish_and_wait(&mut send).await;
                    emit_received(&app, &local, &remote, existing, true, None);
                }
                Err(code) => {
                    write_frame(&mut send, &e(if code == "bad" { "bad" } else { "busy" })).await;
                    finish_and_wait(&mut send).await;
                }
            }
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Dialling side

async fn remote_list(app: &App, dev: &str) -> Result<Vec<EntryView>, &'static str> {
    let conn = connect(app, dev).await?;
    let res = async {
        let (mut send, mut recv) = conn.open_bi().await.map_err(|_| "offline")?;
        if !write_frame(&mut send, &VaultMsg::List).await {
            return Err("offline");
        }
        let _ = send.finish();
        match read_frame(&mut recv, FRAME_TIMEOUT).await {
            Some(VaultMsg::Offer { entries }) => Ok(entries.into_iter().filter(|e| e.validate().is_ok()).take(ev::MAX_ENTRIES).collect()),
            _ => Err("offline"),
        }
    }
    .await;
    let res = res.map_err(|e| if not_member_close(&conn) { "not-member" } else { e });
    conn.close(VarInt::from_u32(CLOSE_DONE), b"done");
    res
}

async fn run_request(app: Arc<App>, job_id: String, dev: String, entry_id: String) {
    let fail = |code: &str| {
        job_set(&app, &job_id, "failed", None, None, Some((code, message_for(code).to_string())), true);
        app.emit("vault.failed", json!({ "jobId": job_id, "deviceId": dev, "entryId": entry_id, "code": code, "message": message_for(code) }));
    };
    let conn = match connect(&app, &dev).await {
        Ok(c) => c,
        Err(code) => return fail(code),
    };
    let res: Result<(EntryView, bool), &'static str> = async {
        let (mut send, mut recv) = conn.open_bi().await.map_err(|_| "offline")?;
        if !write_frame(&mut send, &VaultMsg::Get { entry_id: entry_id.clone() }).await {
            return Err("offline");
        }
        let mut wait = FRAME_TIMEOUT;
        loop {
            match read_frame(&mut recv, wait).await {
                Some(VaultMsg::Wait) => {
                    job_set(&app, &job_id, "waiting-approval", None, None, None, true);
                    wait = ASK_TIMEOUT + FRAME_TIMEOUT;
                }
                Some(VaultMsg::Send { entry }) => {
                    if entry.id != entry_id || entry.validate().is_err() {
                        return Err("bad");
                    }
                    if member(&app, &dev).is_none() {
                        return Err("not-member");
                    }
                    job_set(&app, &job_id, "receiving", Some(0), Some(entry.size), None, true);
                    return match recv_sealed(&app, &mut recv, &entry, &dev, Some(&job_id)).await {
                        Ok(r) => {
                            write_frame(&mut send, &VaultMsg::Done).await;
                            finish_and_wait(&mut send).await;
                            Ok(r)
                        }
                        Err(c) => {
                            write_frame(&mut send, &VaultMsg::Error { code: "bad".into() }).await;
                            let _ = send.finish();
                            Err(c)
                        }
                    };
                }
                Some(VaultMsg::Error { code }) => {
                    return Err(match code.as_str() {
                        "denied" => "denied",
                        "timeout" => "timeout",
                        "busy" => "busy",
                        "unknown" => "unknown",
                        _ => "bad",
                    })
                }
                _ => return Err("offline"),
            }
        }
    }
    .await;
    let res = res.map_err(|e| if not_member_close(&conn) { "not-member" } else { e });
    conn.close(VarInt::from_u32(CLOSE_DONE), b"done");
    match res {
        Ok((local, existing)) => {
            let size = local.size;
            job_set(&app, &job_id, "done", Some(size), Some(size), None, true);
            emit_received(&app, &local, &dev, existing, false, Some(&job_id));
        }
        Err(code) => fail(code),
    }
}

enum Pushed {
    Delivered,
    Have,
    GiveUp,
    Retry,
}

async fn push_entry(app: &Arc<App>, dev: &str, entry: &VaultEntry) -> Pushed {
    if approve(app, dev, &entry.view(), true).await.is_err() {
        return Pushed::GiveUp;
    }
    let Some(_slot) = take_send_slot(app) else { return Pushed::Retry };
    let Ok(conn) = connect(app, dev).await else { return Pushed::Retry };
    let out = async {
        let Ok((mut send, mut recv)) = conn.open_bi().await else { return Pushed::Retry };
        if !write_frame(&mut send, &VaultMsg::Push { entry: entry.view() }).await {
            return Pushed::Retry;
        }
        match read_frame(&mut recv, FRAME_TIMEOUT).await {
            Some(VaultMsg::Accept) => {}
            Some(VaultMsg::Have) => return Pushed::Have,
            Some(VaultMsg::Error { code }) if code == "busy" => return Pushed::Retry,
            Some(VaultMsg::Error { .. }) => return Pushed::GiveUp,
            _ => return if not_member_close(&conn) { Pushed::GiveUp } else { Pushed::Retry },
        }
        match send_sealed(app, &mut send, entry, dev).await {
            Ok(()) => {}
            Err("not-member") => return Pushed::GiveUp,
            Err(_) => {
                let _ = send.reset(VarInt::from_u32(1));
                return Pushed::Retry;
            }
        }
        match read_frame(&mut recv, FRAME_TIMEOUT).await {
            Some(VaultMsg::Done) => {
                emit_sent(app, entry, dev, true);
                Pushed::Delivered
            }
            Some(VaultMsg::Error { code }) if code == "bad" => Pushed::GiveUp,
            _ => Pushed::Retry,
        }
    }
    .await;
    conn.close(VarInt::from_u32(CLOSE_DONE), b"done");
    out
}

/// Send every keys entry to a newly added member; it stays pending (retry in 30 s) if any send could not finish.
async fn push_all(app: Arc<App>, dev: String) {
    let entries: Vec<VaultEntry> = app.vault.lock().index.entries.iter().filter(|e| e.is_keys()).cloned().collect();
    let mut retry = false;
    for e in &entries {
        if member(&app, &dev).is_none() {
            break;
        }
        match push_entry(&app, &dev, e).await {
            Pushed::Retry => retry = true,
            Pushed::Delivered | Pushed::Have | Pushed::GiveUp => {}
        }
    }
    let mut v = app.vault.lock();
    v.pushing.remove(&dev);
    if retry {
        v.retry_at.insert(dev, Instant::now() + PUSH_RETRY);
    } else {
        v.push.pending.retain(|d| *d != dev);
        v.retry_at.remove(&dev);
        let p = v.push.clone();
        drop(v);
        app.vault.save_push(&p);
    }
}

/// Watches membership: a member this device has not seen before gets its keys entries (owner answer 2).
pub async fn manager(app: Arc<App>) {
    loop {
        tokio::select! {
            _ = app.vault.wake.notified() => {}
            _ = tokio::time::sleep(Duration::from_millis(1000)) => {}
        }
        tick(&app);
    }
}

fn tick(app: &Arc<App>) {
    if app.is_locked() {
        return;
    }
    let snap = mesh::group_snap(app);
    let members: Option<Vec<String>> = snap.as_ref().map(|s| s.members.iter().filter(|r| r.device_id != s.me).map(|r| r.device_id.clone()).collect());
    let online: HashSet<String> = members.iter().flatten().filter(|d| app.mesh.is_online(d)).cloned().collect();
    let mut to_push = vec![];
    {
        let mut v = app.vault.lock();
        let mut dirty = false;
        match &members {
            None => {
                if v.push.known.is_some() || !v.push.pending.is_empty() {
                    v.push = PushState::default();
                    dirty = true;
                }
            }
            Some(members) => {
                let has_keys = v.index.entries.iter().any(|e| e.is_keys());
                let VaultState { push, .. } = &mut *v;
                match &mut push.known {
                    None => {
                        push.known = Some(members.clone());
                        dirty = true;
                    }
                    Some(known) => {
                        for m in members {
                            if !known.contains(m) {
                                known.push(m.clone());
                                if has_keys {
                                    push.pending.push(m.clone());
                                }
                                dirty = true;
                            }
                        }
                    }
                }
                let before = push.pending.len();
                push.pending.retain(|d| members.contains(d));
                dirty |= before != push.pending.len();
                let now = Instant::now();
                let ready: Vec<String> = v
                    .push
                    .pending
                    .iter()
                    .filter(|d| online.contains(*d) && !v.pushing.contains(*d) && v.retry_at.get(*d).is_none_or(|t| now >= *t))
                    .cloned()
                    .collect();
                for d in ready {
                    v.pushing.insert(d.clone());
                    to_push.push(d);
                }
            }
        }
        if dirty {
            let p = v.push.clone();
            drop(v);
            app.vault.save_push(&p);
        }
    }
    for d in to_push {
        tokio::spawn(push_all(app.clone(), d));
    }
}
