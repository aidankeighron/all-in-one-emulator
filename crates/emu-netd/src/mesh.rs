//! S6 device mesh: peers (dial members, backoff, online/path), `emumenu/sync/1` (group gossip, signed catalogs, signed
//! `AddrInfo`, state ops), the serve registry and the S6 control methods. Transfers (`blob/1`) are in `blob.rs`.
//!
//! Lock order: `App.st` (S5 state) may be held while taking `Mesh.inner`, never the other way round.
//!
//! sync/1 frames (length-prefixed JSON, one bi stream per connection, one connection per peer):
//! `hello {groupId, heads, gen, haveGen, vector, addrs}` first from both sides (the dialer first; the acceptor closes
//! with 501 "unsupported" unless the first frame is a valid hello); then `ops` (all group ops when the heads
//! differ), `catalog` pages (own catalog only, when the peer's `haveGen` is older), `state` pages (delta above the
//! peer's vector; the last page carries the sender's vector), `addrs`, `ping`/`pong`. Duplicate connections (both
//! sides dialled) keep the one initiated by the lower device id.

use crate::app::{wall_ms, App, CallError};
use crate::net::{self, ALPN_SYNC, CLOSE_DONE, CLOSE_NOT_MEMBER};
use crate::settings::Settings;
use crate::{files, log, testlan};
use emu_core::addrs::AddrInfo;
use emu_core::catalog::{self, Assembler, Catalog, CatalogItem, CatalogPage, GameInfo, MediaInfo};
use emu_core::group::{DeviceRecord, GroupOp};
use emu_core::stateops::{self, StateOp, StateStore, SyncVector};
use emu_core::{b32, wire};
use iroh::endpoint::{Connection, RecvStream, SendStream, VarInt};
use iroh::{EndpointAddr, PublicKey};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::sync::{mpsc, Notify};

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const PING_EVERY: Duration = Duration::from_secs(3);
const LINK_DEAD_AFTER: Duration = Duration::from_secs(12);
const BACKOFF_MIN: Duration = Duration::from_secs(5);
const BACKOFF_MAX: Duration = Duration::from_secs(300);
const ADDRS_REFRESH: Duration = Duration::from_secs(10);
pub const CLOSE_DUP: u32 = 409;
const MAX_SERVE_ITEMS: usize = catalog::MAX_ITEMS;
const MAX_ROOTS: usize = 16;

fn err(code: &'static str, message: impl Into<String>) -> CallError {
    CallError { code, message: message.into() }
}

// ---------------------------------------------------------------------------------------------------------------------
// Test hooks (only with EMU_NETD_TEST_LAN_DIR, i.e. never in packaged builds)

#[derive(Default)]
pub struct TestOpts {
    pub clock_offset_ms: i64,
    pub relay_url: Option<iroh::RelayUrl>,
    pub relay_ca: Vec<rustls_pki_types::CertificateDer<'static>>,
    pub relay_only: bool,
}

impl TestOpts {
    pub fn from_env() -> TestOpts {
        let mut t = TestOpts::default();
        if let Some(v) = std::env::var("EMU_NETD_TEST_CLOCK_OFFSET_MS").ok().and_then(|v| v.parse().ok()) {
            t.clock_offset_ms = v;
        }
        t.relay_url = std::env::var("EMU_NETD_TEST_RELAY_URL").ok().and_then(|v| v.parse().ok());
        if let Some(p) = std::env::var_os("EMU_NETD_TEST_RELAY_CA") {
            if let Ok(der) = std::fs::read(p) {
                t.relay_ca.push(rustls_pki_types::CertificateDer::from(der));
            }
        }
        t.relay_only = t.relay_url.is_some() && std::env::var("EMU_NETD_TEST_RELAY_ONLY").is_ok_and(|v| v == "1");
        t
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Data

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServeItem {
    pub item_id: String,
    pub content_key: String,
    pub sha256: String,
    pub size: u64,
    pub abs_path: String,
    pub kind: String,
    pub category_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub game: Option<GameInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media: Option<MediaInfo>,
}

impl ServeItem {
    fn catalog_item(&self) -> CatalogItem {
        CatalogItem {
            content_key: self.content_key.clone(),
            sha256: Some(self.sha256.clone()),
            size: self.size,
            kind: self.kind.clone(),
            category_id: self.category_id.clone(),
            title: self.title.clone(),
            game: self.game.clone(),
            media: self.media.clone(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct ServeEntry {
    pub item: ServeItem,
    pub path: PathBuf,
    pub size: u64,
    pub mtime_ms: u64,
}

pub fn file_stamp(path: &Path) -> Option<(u64, u64)> {
    let m = std::fs::metadata(path).ok()?;
    if !m.is_file() {
        return None;
    }
    let mt = m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64;
    Some((m.len(), mt))
}

/// An absolute path without `.`/`..` components.
pub fn clean_abs(p: &str) -> Option<PathBuf> {
    let pb = PathBuf::from(p);
    if !pb.is_absolute() || p.contains('\0') {
        return None;
    }
    if pb.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return None;
    }
    Some(pb)
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum SyncFrame {
    Hello { group_id: String, heads: Vec<String>, gen: u64, have_gen: u64, vector: SyncVector, addrs: Vec<AddrInfo> },
    Ops { ops: Vec<GroupOp> },
    Catalog { page: CatalogPage },
    State { ops: Vec<StateOp>, #[serde(default)] vector: Option<SyncVector> },
    Addrs { addrs: Vec<AddrInfo> },
    Ping { n: u64 },
    Pong { n: u64 },
}

struct Link {
    id: u64,
    initiator: String,
    conn: Connection,
    tx: mpsc::UnboundedSender<Vec<u8>>,
    ready: bool,
    sent_heads: Vec<String>,
    peer_has_my_gen: u64,
    peer_vector: SyncVector,
    sent_addrs: HashMap<String, u64>,
    assembler: Assembler,
    state_buf: Vec<StateOp>,
    last_rx: Instant,
    last_ping: Instant,
}

struct Peer {
    name: String,
    platform: String,
    link: Option<Link>,
    dialing: bool,
    next_dial: Instant,
    backoff: Duration,
    last_seen: Option<u64>,
    path: &'static str,
    rtt_ms: Option<u64>,
    error: Option<String>,
}

pub struct MeshState {
    pub settings: Settings,
    pub game_running: bool,
    pub roots: Vec<PathBuf>,
    pub serve: HashMap<String, ServeEntry>,
    my_catalog: Option<Catalog>,
    catalogs: HashMap<String, Catalog>,
    addrs: HashMap<String, AddrInfo>,
    my_addrs_at: Option<Instant>,
    pub state: StateStore,
    state_dirty: bool,
    addrs_dirty: bool,
    peers: HashMap<String, Peer>,
    pub blob_conns: HashMap<String, Connection>,
    peers_view: Value,
    pub jobs: HashMap<String, crate::blob::Job>,
    pub hashing: HashSet<String>,
    pub serving: usize,
}

pub struct Mesh {
    pub dir: PathBuf,
    inner: Mutex<MeshState>,
    pub wake: Notify,
    next_link: AtomicU64,
    pub test: TestOpts,
}

impl Mesh {
    pub fn open(config_dir: &Path, test: TestOpts) -> Mesh {
        let dir = config_dir.join("netd");
        let settings = Settings::load(&dir);
        let roots: Vec<PathBuf> = files::read_json::<Value>(&dir.join("paths.json"))
            .and_then(|v| serde_json::from_value::<Vec<String>>(v["roots"].clone()).ok())
            .unwrap_or_default()
            .iter()
            .filter_map(|r| clean_abs(r))
            .collect();
        let mut serve = HashMap::new();
        if let Some(items) = files::read_json::<Value>(&dir.join("serve.json")).and_then(|v| serde_json::from_value::<Vec<ServeItem>>(v["items"].clone()).ok()) {
            for it in items {
                if let Ok(e) = check_serve_item(it) {
                    serve.insert(e.item.sha256.clone(), e);
                }
            }
        }
        let my_catalog = files::read_json::<Catalog>(&dir.join("catalog.json")).filter(|c| c.verify().is_ok());
        let mut catalogs = HashMap::new();
        if let Ok(rd) = std::fs::read_dir(dir.join("catalogs")) {
            for e in rd.flatten() {
                if let Some(c) = files::read_json::<Catalog>(&e.path()).filter(|c| c.verify().is_ok()) {
                    if e.path().file_stem().and_then(|s| s.to_str()) == Some(c.device_id.as_str()) {
                        catalogs.insert(c.device_id.clone(), c);
                    }
                }
            }
        }
        let addrs: HashMap<String, AddrInfo> = files::read_json::<HashMap<String, AddrInfo>>(&dir.join("addrs.json"))
            .unwrap_or_default()
            .into_iter()
            .filter(|(k, a)| *k == a.device_id && a.verify().is_ok())
            .collect();
        #[allow(clippy::unwrap_or_default)] // new() sets schemaVersion 1; Default would be 0
        let state = files::read_json::<StateStore>(&dir.join("state.json")).map(StateStore::reindex).unwrap_or_else(StateStore::new);
        Mesh {
            dir,
            inner: Mutex::new(MeshState {
                settings,
                game_running: false,
                roots,
                serve,
                my_catalog,
                catalogs,
                addrs,
                my_addrs_at: None,
                state,
                state_dirty: false,
                addrs_dirty: false,
                peers: HashMap::new(),
                blob_conns: HashMap::new(),
                peers_view: Value::Null,
                jobs: HashMap::new(),
                hashing: HashSet::new(),
                serving: 0,
            }),
            wake: Notify::new(),
            next_link: AtomicU64::new(1),
            test,
        }
    }

    pub fn lock(&self) -> MutexGuard<'_, MeshState> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn paused(&self) -> bool {
        let m = self.lock();
        m.settings.pause_while_playing && m.game_running
    }

    pub fn settings(&self) -> Settings {
        self.lock().settings.clone()
    }

    /// Members that list `sha256` in their catalog: (device id, online).
    pub fn sources_for(&self, sha256: &str) -> Vec<(String, bool)> {
        let m = self.lock();
        let mut v: Vec<(String, bool)> = m
            .catalogs
            .values()
            .filter(|c| m.peers.contains_key(&c.device_id) && c.items.iter().any(|i| i.sha256.as_deref() == Some(sha256)))
            .map(|c| (c.device_id.clone(), m.peers.get(&c.device_id).is_some_and(|p| p.link.is_some())))
            .collect();
        v.sort();
        v
    }

    pub fn is_peer(&self, dev: &str) -> bool {
        self.lock().peers.contains_key(dev)
    }

    /// Is member `dev` connected right now (sync link up)?
    pub fn is_online(&self, dev: &str) -> bool {
        self.lock().peers.get(dev).is_some_and(|p| p.link.is_some())
    }

    fn save_catalog(&self, c: &Catalog, mine: bool) {
        let path = if mine { self.dir.join("catalog.json") } else { self.dir.join("catalogs").join(format!("{}.json", c.device_id)) };
        if let Err(e) = files::write_json(&path, &serde_json::to_value(c).unwrap_or(Value::Null)) {
            log::line("warn", &format!("cannot save catalog: {e}"));
        }
    }
}

fn check_serve_item(it: ServeItem) -> Result<ServeEntry, &'static str> {
    if it.item_id.is_empty() || it.item_id.len() > 128 {
        return Err("bad itemId");
    }
    if !catalog::is_sha256_hex(&it.sha256) {
        return Err("needs a full sha256");
    }
    it.catalog_item().validate().map_err(|_| "bad item fields")?;
    let path = clean_abs(&it.abs_path).ok_or("absPath must be absolute")?;
    let (size, mtime_ms) = file_stamp(&path).ok_or("file not found")?;
    if size != it.size {
        return Err("size differs from the file");
    }
    if size > emu_core::transfer::MAX_SIZE {
        return Err("file too large");
    }
    Ok(ServeEntry { item: it, path, size, mtime_ms })
}

// ---------------------------------------------------------------------------------------------------------------------
// Group snapshot (from the S5 state)

pub struct GroupSnap {
    pub me: String,
    pub group_id: String,
    pub heads: Vec<String>,
    pub members: Vec<DeviceRecord>,
    pub identity: Arc<emu_core::identity::Identity>,
}

/// The current group, if this device is a member of one and unlocked.
pub fn group_snap(app: &App) -> Option<GroupSnap> {
    let st = app.lock();
    let g = st.group.as_ref()?;
    let id = st.identity.clone()?;
    if !g.is_member(&st.device_id) {
        return None;
    }
    let mut heads = g.heads().to_vec();
    heads.sort();
    Some(GroupSnap { me: st.device_id.clone(), group_id: g.group_id().into(), heads, members: g.members(), identity: id })
}

fn group_ops(app: &App) -> Vec<GroupOp> {
    app.lock().group.as_ref().map(|g| g.ops().to_vec()).unwrap_or_default()
}

// ---------------------------------------------------------------------------------------------------------------------
// Catalog building

/// Rebuild and sign this device's catalog from the serve registry; bumps the generation only on change.
fn rebuild_catalog(app: &App) -> bool {
    let Some(id) = app.lock().identity.clone() else { return false };
    let mesh = &app.mesh;
    let mut m = mesh.lock();
    let mut items: Vec<CatalogItem> = m.serve.values().map(|e| e.item.catalog_item()).collect();
    items.sort_by(|a, b| (&a.content_key, &a.sha256).cmp(&(&b.content_key, &b.sha256)));
    items.dedup_by(|a, b| a.sha256 == b.sha256);
    if m.my_catalog.as_ref().is_some_and(|c| c.items == items && c.device_id == id.device_id()) {
        return false;
    }
    let prev = m.my_catalog.as_ref().map(|c| c.generation).unwrap_or(0);
    let gen = (prev + 1).max(wall_ms());
    match Catalog::sign(&id, gen, items) {
        Ok(c) => {
            mesh.save_catalog(&c, true);
            m.my_catalog = Some(c);
            drop(m);
            mesh.wake.notify_one();
            true
        }
        Err(e) => {
            log::line("warn", &format!("cannot sign catalog: {e}"));
            false
        }
    }
}

/// Drop a served item whose file changed (size or mtime) until Node registers it again.
pub fn unserve_changed(app: &App, sha256: &str) {
    let removed = app.mesh.lock().serve.remove(sha256).is_some();
    if removed {
        app.log("info", "a served file changed on disk; it is offered again after the library rescans it");
        save_serve(app);
        rebuild_catalog(app);
    }
}

fn save_serve(app: &App) {
    let items: Vec<ServeItem> = app.mesh.lock().serve.values().map(|e| e.item.clone()).collect();
    let _ = files::write_json(&app.mesh.dir.join("serve.json"), &json!({ "schemaVersion": 1, "items": items }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Control methods

pub fn handles(method: &str) -> bool {
    ["paths.", "serve.", "settings.", "game.", "peers.", "catalog.", "state.", "transfer."].iter().any(|p| method.starts_with(p))
}

pub fn call(app: &Arc<App>, method: &str, p: &Value) -> Result<Value, CallError> {
    let mesh = &app.mesh;
    match method {
        "paths.set" => {
            let roots: Vec<String> = serde_json::from_value(p.get("roots").cloned().unwrap_or(Value::Null)).map_err(|_| err("bad_request", "roots must be a list of absolute paths"))?;
            if roots.len() > MAX_ROOTS {
                return Err(err("bad_request", "too many roots"));
            }
            let mut out = vec![];
            for r in &roots {
                let pb = clean_abs(r).ok_or_else(|| err("bad_request", "roots must be absolute paths without '..'"))?;
                out.push(std::fs::canonicalize(&pb).unwrap_or(pb));
            }
            let strs: Vec<String> = out.iter().map(|p| p.to_string_lossy().to_string()).collect();
            mesh.lock().roots = out;
            let _ = files::write_json(&mesh.dir.join("paths.json"), &json!({ "schemaVersion": 1, "roots": strs }));
            Ok(json!({ "roots": strs }))
        }
        "serve.set" => {
            let items: Vec<Value> = serde_json::from_value(p.get("items").cloned().unwrap_or(Value::Null)).map_err(|_| err("bad_request", "items must be a list"))?;
            if items.len() > MAX_SERVE_ITEMS {
                return Err(err("limit", "more than 50,000 items"));
            }
            let mut serve = HashMap::new();
            let mut skipped = vec![];
            // S7: nothing from the keys vault is ever served over blob/1.
            let vault_dir = std::fs::canonicalize(&app.vault.dir).unwrap_or_else(|_| app.vault.dir.clone());
            let in_vault = |e: &ServeEntry| e.path.starts_with(&app.vault.dir) || std::fs::canonicalize(&e.path).is_ok_and(|p| p.starts_with(&vault_dir));
            for raw in items {
                let item_id = raw.get("itemId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                match serde_json::from_value::<ServeItem>(raw).map_err(|_| "bad item fields").and_then(check_serve_item).and_then(|e| if in_vault(&e) { Err("not allowed") } else { Ok(e) }) {
                    Ok(e) => {
                        serve.insert(e.item.sha256.clone(), e);
                    }
                    Err(reason) => skipped.push(json!({ "itemId": item_id, "reason": reason })),
                }
            }
            let n = serve.len();
            mesh.lock().serve = serve;
            save_serve(app);
            rebuild_catalog(app);
            let gen = mesh.lock().my_catalog.as_ref().map(|c| c.generation).unwrap_or(0);
            Ok(json!({ "served": n, "skipped": skipped, "generation": gen }))
        }
        "serve.list" => {
            let m = mesh.lock();
            let mut v: Vec<&ServeItem> = m.serve.values().map(|e| &e.item).collect();
            v.sort_by(|a, b| a.item_id.cmp(&b.item_id));
            Ok(json!({ "items": v, "generation": m.my_catalog.as_ref().map(|c| c.generation).unwrap_or(0) }))
        }
        "settings.get" => Ok(mesh.lock().settings.view()),
        "settings.set" => {
            let (rebuild, view) = {
                let mut m = mesh.lock();
                let rebuild = m.settings.update(p).map_err(|e| err("bad_request", e))?;
                m.settings.save(&mesh.dir).map_err(|e| err("io", e))?;
                m.my_addrs_at = None; // re-sign AddrInfo (manual addresses may have changed)
                (rebuild, m.settings.view())
            };
            mesh.wake.notify_one();
            if rebuild {
                tokio::spawn(net::restart(app.clone()));
            }
            Ok(json!({ "settings": view, "restarting": rebuild }))
        }
        "game.running" => {
            let on = p.get("on").and_then(|v| v.as_bool()).ok_or_else(|| err("bad_request", "on must be true or false"))?;
            let paused = {
                let mut m = mesh.lock();
                m.game_running = on;
                m.settings.pause_while_playing && on
            };
            app.emit("transfer.paused", json!({ "paused": paused, "gameRunning": on }));
            mesh.wake.notify_one();
            Ok(json!({ "gameRunning": on, "paused": paused }))
        }
        "peers.list" => Ok(peers_view(app)),
        "catalog.list" => Ok(catalog_view(app)),
        "catalog.mine" => {
            let m = mesh.lock();
            Ok(json!({ "generation": m.my_catalog.as_ref().map(|c| c.generation).unwrap_or(0), "items": m.my_catalog.as_ref().map(|c| c.items.clone()).unwrap_or_default() }))
        }
        "state.push" => {
            let ops = p.get("ops").and_then(|v| v.as_array()).ok_or_else(|| err("bad_request", "ops must be a list"))?;
            if ops.len() > 1000 {
                return Err(err("limit", "at most 1000 ops per call"));
            }
            let wall = app.hlc_wall();
            let mut st = app.lock();
            let id = st.identity.clone().ok_or_else(|| err("locked", "device secrets are locked"))?;
            let mut m = mesh.lock();
            let mut n = 0;
            for o in ops {
                let (Some(ck), Some(field)) = (o.get("contentKey").and_then(|v| v.as_str()), o.get("field").and_then(|v| v.as_str())) else {
                    return Err(err("bad_request", "each op needs contentKey and field"));
                };
                let value = o.get("value").cloned().unwrap_or(Value::Null);
                m.state.local(&id, &mut st.clock, wall, ck, field, value)?;
                n += 1;
            }
            m.state_dirty = true;
            drop(m);
            drop(st);
            mesh.wake.notify_one();
            Ok(json!({ "ops": n }))
        }
        "state.all" => {
            let m = mesh.lock();
            Ok(Value::Array(m.state.all().iter().map(op_view).collect()))
        }
        m if m.starts_with("transfer.") => crate::blob::call(app, m, p),
        _ => Err(err("unknown_method", format!("unknown method {method}"))),
    }
}

fn op_view(o: &StateOp) -> Value {
    json!({ "contentKey": o.content_key, "field": o.field, "value": o.value, "hlc": o.hlc, "by": o.by })
}

fn peers_view(app: &App) -> Value {
    let m = app.mesh.lock();
    let mut v: Vec<Value> = m
        .peers
        .iter()
        .map(|(id, p)| {
            json!({
                "deviceId": id,
                "name": p.name,
                "platform": p.platform,
                "online": p.link.is_some(),
                "path": if p.link.is_some() { p.path } else { "none" },
                "rttMs": p.rtt_ms,
                "lastSeenAt": p.last_seen,
                "catalogGeneration": m.catalogs.get(id).map(|c| c.generation),
                "error": p.error,
            })
        })
        .collect();
    v.sort_by(|a, b| a["deviceId"].as_str().cmp(&b["deviceId"].as_str()));
    Value::Array(v)
}

/// Merged view of every member's catalog, one entry per sha256 with its sources.
fn catalog_view(app: &App) -> Value {
    let m = app.mesh.lock();
    let mut by_sha: BTreeMap<String, (CatalogItem, Vec<Value>)> = BTreeMap::new();
    let mut devs: Vec<&String> = m.catalogs.keys().filter(|d| m.peers.contains_key(*d)).collect();
    devs.sort();
    for d in devs {
        let c = &m.catalogs[d];
        let p = &m.peers[d];
        for it in &c.items {
            let Some(sha) = &it.sha256 else { continue };
            let src = json!({ "deviceId": d, "name": p.name, "online": p.link.is_some() });
            by_sha.entry(sha.clone()).or_insert_with(|| (it.clone(), vec![])).1.push(src);
        }
    }
    Value::Array(
        by_sha
            .into_values()
            .map(|(it, sources)| {
                let mut v = serde_json::to_value(&it).unwrap_or(Value::Null);
                v["sources"] = Value::Array(sources);
                v
            })
            .collect(),
    )
}

// ---------------------------------------------------------------------------------------------------------------------
// Manager: membership, dialling, AddrInfo, health, pushing changes

pub async fn manager(app: Arc<App>) {
    let mut last_state_save = Instant::now();
    loop {
        tokio::select! {
            _ = app.mesh.wake.notified() => {}
            _ = tokio::time::sleep(Duration::from_millis(1000)) => {}
        }
        tick(&app);
        if last_state_save.elapsed() >= Duration::from_millis(500) {
            save_dirty(&app);
            last_state_save = Instant::now();
        }
    }
}

/// Write the state op log / addresses if they changed (also called on shutdown).
pub fn save_dirty(app: &App) {
    let mesh = &app.mesh;
    let (state, addrs) = {
        let mut m = mesh.lock();
        let s = m.state_dirty.then(|| serde_json::to_value(&m.state).unwrap_or(Value::Null));
        let a = m.addrs_dirty.then(|| serde_json::to_value(&m.addrs).unwrap_or(Value::Null));
        m.state_dirty = false;
        m.addrs_dirty = false;
        (s, a)
    };
    if let Some(s) = state {
        let _ = files::write_json(&mesh.dir.join("state.json"), &s);
    }
    if let Some(a) = addrs {
        let _ = files::write_json(&mesh.dir.join("addrs.json"), &a);
    }
}

fn tick(app: &Arc<App>) {
    let snap = group_snap(app);
    let mesh = &app.mesh;
    let now = Instant::now();
    let mut changed = false;
    let mut catalog_changed = false;

    // 1. Membership
    {
        let mut m = mesh.lock();
        let members: HashMap<String, &DeviceRecord> = snap.as_ref().map(|s| s.members.iter().filter(|r| r.device_id != s.me).map(|r| (r.device_id.clone(), r)).collect()).unwrap_or_default();
        let gone: Vec<String> = m.peers.keys().filter(|d| !members.contains_key(*d)).cloned().collect();
        for d in gone {
            if let Some(p) = m.peers.remove(&d) {
                if let Some(l) = p.link {
                    l.conn.close(VarInt::from_u32(CLOSE_NOT_MEMBER), b"not a member");
                }
            }
            if let Some(c) = m.blob_conns.remove(&d) {
                c.close(VarInt::from_u32(CLOSE_NOT_MEMBER), b"not a member");
            }
            if m.catalogs.remove(&d).is_some() {
                let _ = std::fs::remove_file(mesh.dir.join("catalogs").join(format!("{d}.json")));
                catalog_changed = true;
            }
            if m.addrs.remove(&d).is_some() {
                m.addrs_dirty = true;
            }
            log::line("info", &format!("device {d} is no longer a member: connections closed"));
            changed = true;
        }
        let me = snap.as_ref().map(|s| s.me.clone()).unwrap_or_default();
        for (d, r) in &members {
            let p = m.peers.entry(d.clone()).or_insert_with(|| {
                changed = true;
                Peer {
                    name: r.name.clone(),
                    platform: r.platform.clone(),
                    link: None,
                    dialing: false,
                    // The higher id waits a moment so both sides rarely dial at once.
                    next_dial: now + if me.as_str() > d.as_str() { Duration::from_millis(700) } else { Duration::ZERO },
                    backoff: BACKOFF_MIN,
                    last_seen: None,
                    path: "none",
                    rtt_ms: None,
                    error: None,
                }
            });
            if p.name != r.name || p.platform != r.platform {
                p.name = r.name.clone();
                p.platform = r.platform.clone();
                changed = true;
            }
        }
        if snap.is_none() {
            // Not in a group (or removed): forget every stored peer catalog / address.
            let ids: Vec<String> = m.catalogs.keys().cloned().collect();
            for d in ids {
                m.catalogs.remove(&d);
                let _ = std::fs::remove_file(mesh.dir.join("catalogs").join(format!("{d}.json")));
                catalog_changed = true;
            }
        }
    }
    let Some(snap) = snap else {
        if changed || catalog_changed {
            emit_peers(app, true);
            app.emit("catalog.changed", json!({}));
        }
        return;
    };

    // 2. My AddrInfo
    refresh_my_addrs(app, &snap);

    // 3. Dial, health, ping
    let mut to_dial = vec![];
    {
        let mut m = mesh.lock();
        for (d, p) in m.peers.iter_mut() {
            match &mut p.link {
                None => {
                    if !p.dialing && now >= p.next_dial {
                        p.dialing = true;
                        to_dial.push(d.clone());
                    }
                }
                Some(l) => {
                    if l.conn.close_reason().is_some() || l.last_rx.elapsed() > LINK_DEAD_AFTER {
                        l.conn.close(VarInt::from_u32(CLOSE_DONE), b"timeout");
                        continue;
                    }
                    let (path, rtt) = path_of(&l.conn);
                    if path != p.path || rtt.map(|r| r / 20) != p.rtt_ms.map(|r| r / 20) {
                        p.path = path;
                        p.rtt_ms = rtt;
                        changed = true;
                    }
                    if l.last_ping.elapsed() >= PING_EVERY {
                        l.last_ping = Instant::now();
                        send(l, &SyncFrame::Ping { n: wall_ms() });
                    }
                }
            }
        }
    }
    for d in to_dial {
        tokio::spawn(dial(app.clone(), d));
    }

    // 4. Push changes to ready links
    let ops = group_ops(app);
    {
        let mut m = mesh.lock();
        let MeshState { peers, my_catalog, state, addrs, .. } = &mut *m;
        for p in peers.values_mut() {
            if let Some(l) = p.link.as_mut().filter(|l| l.ready) {
                push_link(l, &snap, &ops, my_catalog.as_ref(), state, addrs);
            }
        }
    }
    if changed {
        emit_peers(app, false);
    }
    if catalog_changed {
        app.emit("catalog.changed", json!({}));
    }
}

fn path_of(conn: &Connection) -> (&'static str, Option<u64>) {
    let paths = conn.paths();
    match paths.iter().find(|p| p.is_selected()) {
        Some(p) => (if p.is_relay() { "relay" } else { "direct" }, Some(p.rtt().as_millis() as u64)),
        None => ("none", None),
    }
}

fn emit_peers(app: &App, force: bool) {
    let v = peers_view(app);
    let mut m = app.mesh.lock();
    if force || m.peers_view != v {
        m.peers_view = v.clone();
        drop(m);
        app.emit("peers.changed", json!({ "peers": v }));
    }
}

fn refresh_my_addrs(app: &App, snap: &GroupSnap) {
    let mesh = &app.mesh;
    let due = mesh.lock().my_addrs_at.is_none_or(|t| t.elapsed() >= ADDRS_REFRESH);
    if !due {
        return;
    }
    let (ep, mut direct) = {
        let st = app.lock();
        (st.endpoint.clone(), st.my_addrs.clone())
    };
    let Some(ep) = ep else { return };
    let addr = ep.addr();
    for a in addr.ip_addrs() {
        if app.test_lan.is_none() || a.ip().is_loopback() {
            direct.push(a.to_string());
        }
    }
    let relay = addr.relay_urls().next().map(|u| u.to_string()).filter(|u| emu_core::addrs::valid_relay_url(u));
    let port = ep.bound_sockets().first().map(|a| a.port()).unwrap_or(0);
    direct.sort();
    direct.dedup();
    direct.truncate(emu_core::addrs::MAX_ADDRS);
    let mut m = mesh.lock();
    let mut manual = m.settings.manual_socket_addrs(port);
    manual.sort();
    manual.dedup();
    m.my_addrs_at = Some(Instant::now());
    if let Some(cur) = m.addrs.get(&snap.me) {
        if cur.direct == direct && cur.manual == manual && cur.relay_url == relay {
            return;
        }
    }
    match AddrInfo::sign(&snap.identity, relay, direct, manual, wall_ms()) {
        Ok(a) => {
            m.addrs.insert(snap.me.clone(), a);
            m.addrs_dirty = true;
        }
        Err(e) => {
            log::line("warn", &format!("cannot sign addresses: {e}"));
        }
    }
}

/// Send what the peer is missing: group ops, my catalog, state delta, newer addresses.
fn push_link(l: &mut Link, snap: &GroupSnap, ops: &[GroupOp], my_catalog: Option<&Catalog>, state: &StateStore, addrs: &HashMap<String, AddrInfo>) {
    if l.sent_heads != snap.heads {
        for chunk in ops.chunks(100) {
            send(l, &SyncFrame::Ops { ops: chunk.to_vec() });
        }
        l.sent_heads = snap.heads.clone();
    }
    if let Some(c) = my_catalog {
        if l.peer_has_my_gen < c.generation {
            for page in c.pages() {
                send(l, &SyncFrame::Catalog { page });
            }
            l.peer_has_my_gen = c.generation;
        }
    }
    let delta = state.delta_for(&l.peer_vector);
    let my_vec = &state.vector;
    let behind = my_vec.iter().any(|(k, v)| l.peer_vector.get(k).is_none_or(|pv| v > pv));
    if !delta.is_empty() || behind {
        let pages: Vec<&[StateOp]> = if delta.is_empty() { vec![&[]] } else { delta.chunks(stateops::PAGE_OPS).collect() };
        let last = pages.len() - 1;
        for (i, page) in pages.into_iter().enumerate() {
            send(l, &SyncFrame::State { ops: page.to_vec(), vector: (i == last).then(|| my_vec.clone()) });
        }
        for (k, v) in my_vec {
            let e = l.peer_vector.entry(k.clone()).or_default();
            if v > e {
                *e = v.clone();
            }
        }
    }
    let members: HashSet<&String> = snap.members.iter().map(|r| &r.device_id).collect();
    let newer: Vec<AddrInfo> = addrs.values().filter(|a| members.contains(&a.device_id) && l.sent_addrs.get(&a.device_id).is_none_or(|at| a.at > *at)).cloned().collect();
    if !newer.is_empty() {
        for a in &newer {
            l.sent_addrs.insert(a.device_id.clone(), a.at);
        }
        send(l, &SyncFrame::Addrs { addrs: newer });
    }
}

fn send(l: &Link, f: &SyncFrame) {
    match wire::encode_json(f) {
        Ok(b) => {
            let _ = l.tx.send(b);
        }
        Err(e) => {
            log::line("warn", &format!("sync frame not sent: {e}"));
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Dialling

pub fn public_key(dev: &str) -> Option<PublicKey> {
    b32::decode_fixed::<32>(dev).ok().and_then(|b| PublicKey::from_bytes(&b).ok())
}

/// Where to dial `dev`: its signed AddrInfo (direct, manual, relay) plus, in test mode, the test LAN file.
pub fn endpoint_addr(app: &App, dev: &str) -> Option<EndpointAddr> {
    let pk = public_key(dev)?;
    let mut addr = EndpointAddr::new(pk);
    let mesh = &app.mesh;
    if mesh.test.relay_only {
        return mesh.test.relay_url.clone().map(|u| addr.with_relay_url(u));
    }
    let relays_on = mesh.test.relay_url.is_some() || !matches!(mesh.lock().settings.relay_mode(), iroh::RelayMode::Disabled);
    if let Some(a) = mesh.lock().addrs.get(dev).cloned() {
        for sa in a.socket_addrs() {
            if app.test_lan.is_none() || sa.ip().is_loopback() {
                addr = addr.with_ip_addr(sa);
            }
        }
        if relays_on {
            if let Some(u) = a.relay_url.as_deref().and_then(|u| u.parse().ok()) {
                addr = addr.with_relay_url(u);
            }
        }
    }
    if let Some(dir) = &app.test_lan {
        for a in testlan::read_addrs(dir, dev) {
            if let Ok(sa) = a.parse() {
                addr = addr.with_ip_addr(sa);
            }
        }
    }
    Some(addr)
}

async fn dial(app: Arc<App>, dev: String) {
    let ep = app.lock().endpoint.clone();
    let res = match (ep, endpoint_addr(&app, &dev)) {
        (Some(ep), Some(addr)) => tokio::time::timeout(CONNECT_TIMEOUT, ep.connect(addr, ALPN_SYNC)).await.map_err(|_| "offline".to_string()).and_then(|r| r.map_err(|_| "offline".to_string())),
        _ => Err("network unavailable".into()),
    };
    match res {
        Ok(conn) => run_link(app, conn, dev, true).await,
        Err(e) => {
            let mut m = app.mesh.lock();
            if let Some(p) = m.peers.get_mut(&dev) {
                p.dialing = false;
                p.error = Some(e);
                p.next_dial = Instant::now() + p.backoff;
                p.backoff = (p.backoff * 2).min(BACKOFF_MAX);
            }
        }
    }
}

/// Reset dial backoff for everyone (network or settings changed).
pub fn redial_now(app: &App) {
    let mut m = app.mesh.lock();
    for p in m.peers.values_mut() {
        p.next_dial = Instant::now();
        p.backoff = BACKOFF_MIN;
    }
    drop(m);
    app.mesh.wake.notify_one();
}

/// Close every link and blob connection (endpoint restart).
pub fn drop_all(app: &App) {
    let mut m = app.mesh.lock();
    for p in m.peers.values_mut() {
        if let Some(l) = p.link.take() {
            l.conn.close(VarInt::from_u32(CLOSE_DONE), b"restart");
        }
        p.dialing = false;
    }
    for (_, c) in m.blob_conns.drain() {
        c.close(VarInt::from_u32(CLOSE_DONE), b"restart");
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// A sync link (either side)

async fn read_frame(recv: &mut RecvStream) -> Option<Vec<u8>> {
    let mut h = [0u8; 4];
    recv.read_exact(&mut h).await.ok()?;
    let n = wire::payload_len(h).ok()?;
    let mut buf = vec![0u8; n];
    recv.read_exact(&mut buf).await.ok()?;
    Some(buf)
}

async fn writer(mut send: SendStream, mut rx: mpsc::UnboundedReceiver<Vec<u8>>) {
    while let Some(b) = rx.recv().await {
        if send.write_all(&b).await.is_err() {
            break;
        }
    }
    let _ = send.finish();
}

pub async fn run_link(app: Arc<App>, conn: Connection, dev: String, initiator_me: bool) {
    let me = app.device_id();
    let streams = if initiator_me { conn.open_bi().await.ok() } else { tokio::time::timeout(CONNECT_TIMEOUT, conn.accept_bi()).await.ok().and_then(|r| r.ok()) };
    let Some((send_s, mut recv)) = streams else {
        clear_dialing(&app, &dev, "offline");
        conn.close(VarInt::from_u32(CLOSE_DONE), b"no stream");
        return;
    };
    // The dialer speaks first. The acceptor sends nothing until it has a valid hello; anything else (another protocol
    // version, junk) is closed with 501 "unsupported".
    let mut first = None;
    if !initiator_me {
        let got = tokio::time::timeout(CONNECT_TIMEOUT, read_frame(&mut recv)).await.ok().flatten();
        match got.and_then(|b| wire::decode_json::<SyncFrame>(&b).ok()) {
            Some(h @ SyncFrame::Hello { .. }) => first = Some(h),
            _ => {
                conn.close(VarInt::from_u32(net::CLOSE_NOT_YET), b"unsupported");
                let _ = tokio::time::timeout(Duration::from_secs(2), conn.closed()).await;
                return;
            }
        }
    }
    let Some(snap) = group_snap(&app) else {
        conn.close(VarInt::from_u32(CLOSE_NOT_MEMBER), b"not a member");
        return;
    };
    let id = app.mesh.next_link.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::unbounded_channel();
    let initiator = if initiator_me { me.clone() } else { dev.clone() };
    {
        let mut m = app.mesh.lock();
        let have_gen = m.catalogs.get(&dev).map(|c| c.generation).unwrap_or(0);
        let gen = m.my_catalog.as_ref().map(|c| c.generation).unwrap_or(0);
        let vector = m.state.vector.clone();
        let addrs: Vec<AddrInfo> = m.addrs.values().filter(|a| snap.members.iter().any(|r| r.device_id == a.device_id)).cloned().collect();
        let Some(p) = m.peers.get_mut(&dev) else {
            drop(m);
            conn.close(VarInt::from_u32(CLOSE_NOT_MEMBER), b"not a member");
            return;
        };
        if let Some(old) = &p.link {
            if old.conn.close_reason().is_none() {
                let winner = if me < dev { &me } else { &dev };
                if old.initiator == *winner && initiator != *winner {
                    drop(m);
                    conn.close(VarInt::from_u32(CLOSE_DUP), b"duplicate");
                    return;
                }
                old.conn.close(VarInt::from_u32(CLOSE_DUP), b"duplicate");
            }
        }
        let mut l = Link {
            id,
            initiator,
            conn: conn.clone(),
            tx,
            ready: false,
            sent_heads: vec![],
            peer_has_my_gen: 0,
            peer_vector: SyncVector::new(),
            sent_addrs: HashMap::new(),
            assembler: Assembler::default(),
            state_buf: vec![],
            last_rx: Instant::now(),
            last_ping: Instant::now(),
        };
        for a in &addrs {
            l.sent_addrs.insert(a.device_id.clone(), a.at);
        }
        send(&l, &SyncFrame::Hello { group_id: snap.group_id.clone(), heads: snap.heads.clone(), gen, have_gen, vector, addrs });
        p.link = Some(l);
        p.dialing = false;
        p.backoff = BACKOFF_MIN;
        p.error = None;
        p.last_seen = Some(wall_ms());
        let (path, rtt) = path_of(&conn);
        p.path = path;
        p.rtt_ms = rtt;
    }
    log::line("info", &format!("connected to {dev} ({})", path_of(&conn).0));
    emit_peers(&app, false);
    app.emit("catalog.changed", json!({ "deviceId": dev }));
    let w = tokio::spawn(writer(send_s, rx));
    let mut alive = first.is_none_or(|h| on_frame(&app, &dev, id, h));
    while alive {
        let Some(buf) = read_frame(&mut recv).await else { break };
        let Ok(f) = wire::decode_json::<SyncFrame>(&buf) else {
            log::line("warn", &format!("bad sync frame from {dev}"));
            break;
        };
        alive = on_frame(&app, &dev, id, f);
    }
    {
        let mut m = app.mesh.lock();
        if let Some(p) = m.peers.get_mut(&dev) {
            if p.link.as_ref().is_some_and(|l| l.id == id) {
                p.link = None;
                p.path = "none";
                p.rtt_ms = None;
                p.next_dial = Instant::now() + Duration::from_millis(500);
            }
        }
    }
    w.abort();
    conn.close(VarInt::from_u32(CLOSE_DONE), b"done");
    emit_peers(&app, false);
    app.emit("catalog.changed", json!({ "deviceId": dev }));
    app.mesh.wake.notify_one();
}

fn clear_dialing(app: &App, dev: &str, e: &str) {
    let mut m = app.mesh.lock();
    if let Some(p) = m.peers.get_mut(dev) {
        p.dialing = false;
        p.error = Some(e.into());
        p.next_dial = Instant::now() + p.backoff;
    }
}

/// Handle one frame; false = close the link.
fn on_frame(app: &Arc<App>, dev: &str, link_id: u64, f: SyncFrame) -> bool {
    let mesh = &app.mesh;
    let wall = wall_ms();
    {
        let mut m = mesh.lock();
        let Some(p) = m.peers.get_mut(dev) else { return false };
        p.last_seen = Some(wall);
        match p.link.as_mut() {
            Some(l) if l.id == link_id => l.last_rx = Instant::now(),
            _ => return false,
        }
    }
    let with_link = |f: &mut dyn FnMut(&mut Link)| {
        let mut m = mesh.lock();
        if let Some(l) = m.peers.get_mut(dev).and_then(|p| p.link.as_mut()).filter(|l| l.id == link_id) {
            f(l);
        }
    };
    match f {
        SyncFrame::Hello { group_id, heads, gen: _, have_gen, vector, addrs } => {
            let Some(snap) = group_snap(app) else { return false };
            if group_id != snap.group_id {
                log::line("warn", &format!("{dev} is in another group; closing"));
                return false;
            }
            let mut sorted = heads;
            sorted.sort();
            with_link(&mut |l| {
                l.ready = true;
                l.peer_has_my_gen = have_gen;
                l.peer_vector = vector.clone();
                l.sent_heads = if sorted == snap.heads { snap.heads.clone() } else { vec![] };
            });
            merge_addrs(app, addrs);
            mesh.wake.notify_one();
        }
        SyncFrame::Ops { ops } => {
            if app.merge_group_ops(ops) > 0 {
                mesh.wake.notify_one();
            }
        }
        SyncFrame::Catalog { page } => {
            let mut done = None;
            let mut bad = false;
            with_link(&mut |l| match l.assembler.push(page.clone()) {
                Ok(c) => done = c,
                Err(_) => bad = true,
            });
            if bad {
                log::line("warn", &format!("bad catalog from {dev}"));
            }
            if let Some(c) = done {
                if c.device_id != dev {
                    log::line("warn", &format!("{dev} sent a catalog of another device; ignored"));
                } else {
                    let mut m = mesh.lock();
                    if m.catalogs.get(dev).is_none_or(|old| c.generation > old.generation) {
                        mesh.save_catalog(&c, false);
                        let generation = c.generation;
                        let items = c.items.len();
                        m.catalogs.insert(dev.to_string(), c);
                        drop(m);
                        app.emit("catalog.changed", json!({ "deviceId": dev, "generation": generation, "items": items }));
                        emit_peers(app, false);
                    }
                }
            }
        }
        SyncFrame::State { ops, vector } => {
            let mut batch = None;
            with_link(&mut |l| {
                if l.state_buf.len() + ops.len() > stateops::MAX_OPS {
                    l.state_buf.clear();
                    return;
                }
                l.state_buf.extend(ops.iter().cloned());
                if let Some(v) = &vector {
                    batch = Some((std::mem::take(&mut l.state_buf), v.clone()));
                }
            });
            if let Some((ops, v)) = batch {
                let members: HashSet<String> = group_snap(app).map(|s| s.members.into_iter().map(|r| r.device_id).collect()).unwrap_or_default();
                let wall = app.hlc_wall();
                let won = {
                    let mut st = app.lock();
                    let mut m = mesh.lock();
                    let (won, refused) = m.state.merge(ops, &v, &|d| members.contains(d), &mut st.clock, wall);
                    if refused > 0 {
                        log::line("warn", &format!("{refused} state ops from {dev} were refused"));
                    }
                    m.state_dirty = true;
                    // The sender covers at least what it sent us.
                    if let Some(l) = m.peers.get_mut(dev).and_then(|p| p.link.as_mut()).filter(|l| l.id == link_id) {
                        for (k, x) in &v {
                            let e = l.peer_vector.entry(k.clone()).or_default();
                            if x > e {
                                *e = x.clone();
                            }
                        }
                    }
                    won
                };
                if !won.is_empty() {
                    app.emit("state.apply", json!({ "ops": won.iter().map(op_view).collect::<Vec<_>>() }));
                    mesh.wake.notify_one();
                }
            }
        }
        SyncFrame::Addrs { addrs } => {
            if merge_addrs(app, addrs) {
                mesh.wake.notify_one();
            }
        }
        SyncFrame::Ping { n } => with_link(&mut |l| send(l, &SyncFrame::Pong { n })),
        SyncFrame::Pong { .. } => {}
    }
    true
}

fn merge_addrs(app: &App, addrs: Vec<AddrInfo>) -> bool {
    let Some(snap) = group_snap(app) else { return false };
    let mut m = app.mesh.lock();
    let mut changed = false;
    for a in addrs.into_iter().take(64) {
        if a.device_id == snap.me || !snap.members.iter().any(|r| r.device_id == a.device_id) || a.verify().is_err() {
            continue;
        }
        if m.addrs.get(&a.device_id).is_none_or(|cur| a.at > cur.at) {
            m.addrs.insert(a.device_id.clone(), a);
            changed = true;
        }
    }
    if changed {
        m.addrs_dirty = true;
    }
    changed
}

/// An incoming sync/1 connection from a device this group removed (S5 P5: it must learn that it was removed). After
/// its hello for this group, it gets `ops` frames with `proof` only (the removes that target it and their causal past,
/// see `Group::removal_proof`): no hello back, no catalog, state, addresses or later group ops. Then the connection is
/// closed with 403 like any non-member. Junk or another group: 403 at once, nothing sent.
pub async fn serve_removed(app: Arc<App>, conn: Connection, remote: String, proof: Vec<GroupOp>) {
    let group_id = app.lock().group.as_ref().map(|g| g.group_id().to_string());
    let streams = tokio::time::timeout(CONNECT_TIMEOUT, conn.accept_bi()).await.ok().and_then(|r| r.ok());
    if let Some((mut send_s, mut recv)) = streams {
        let hello = tokio::time::timeout(CONNECT_TIMEOUT, read_frame(&mut recv)).await.ok().flatten().and_then(|b| wire::decode_json::<SyncFrame>(&b).ok());
        if matches!(&hello, Some(SyncFrame::Hello { group_id: g, .. }) if group_id.as_ref() == Some(g)) {
            let mut sent = true;
            for chunk in proof.chunks(100) {
                let Ok(b) = wire::encode_json(&SyncFrame::Ops { ops: chunk.to_vec() }) else {
                    sent = false;
                    break;
                };
                if !matches!(tokio::time::timeout(CONNECT_TIMEOUT, send_s.write_all(&b)).await, Ok(Ok(()))) {
                    sent = false;
                    break;
                }
            }
            if sent {
                let _ = send_s.finish();
                let _ = tokio::time::timeout(Duration::from_secs(2), send_s.stopped()).await;
                app.log("info", &format!("told removed device {remote} that it was removed"));
                // Let it read the ops and hang up itself (closing first could drop data it has not read yet).
                let _ = tokio::time::timeout(CONNECT_TIMEOUT, conn.closed()).await;
            }
        } else {
            app.log("info", &format!("refused non-member {remote}"));
        }
    }
    conn.close(VarInt::from_u32(CLOSE_NOT_MEMBER), b"not a member");
    let _ = tokio::time::timeout(Duration::from_secs(2), conn.closed()).await;
}

/// An incoming sync/1 connection from a member.
pub async fn accept_sync(app: Arc<App>, conn: Connection, remote: String) {
    // The manager may not have created the peer entry yet (member just added): do it now.
    app.mesh.wake.notify_one();
    for _ in 0..20 {
        if app.mesh.is_peer(&remote) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        tick(&app);
    }
    run_link(app, conn, remote, false).await;
}
