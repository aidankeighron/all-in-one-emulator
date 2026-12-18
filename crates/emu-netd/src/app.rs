//! netd state and the control methods (S5 part): identity, profile, group, pairing sessions.

use crate::farewell::{self, Parting};
use crate::{log, mdns, mesh, net, testlan, Args};
use emu_core::group::{DeviceRecord, Group, GroupState};
use emu_core::hlc::Clock;
use emu_core::identity::{self, Identity, Loaded, Profile};
use emu_core::pair::{self, AOut, GroupInfo, Limiter, MemberSession, Mode, NOut, NewSession, PairQr, PairView, Phase};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, mpsc};

/// How often an unanswered QR/code screen is renewed (5 min each) before it just expires.
const MAX_REFRESHES: u32 = 6;

#[allow(clippy::large_enum_variant)]
pub enum ConnCmd {
    Send(pair::Frame),
    Close,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    None,
    New,
    Member,
}

pub struct State {
    pub identity: Option<Arc<Identity>>,
    pub device_id: String,
    box_pub: String,
    locked: bool,
    lock_reason: Option<&'static str>,
    profile: Profile,
    pub group: Option<Group>,
    pub clock: Clock,
    limiter: Limiter,
    new: Option<NewSession>,
    new_refreshes: u32,
    member: Option<MemberSession>,
    member_gen: u64,
    role: Role,
    n_conns: HashMap<u64, mpsc::UnboundedSender<ConnCmd>>,
    a_conn: Option<mpsc::UnboundedSender<ConnCmd>>,
    next_conn: u64,
    pub endpoint: Option<iroh::Endpoint>,
    pub my_addrs: Vec<String>,
    advertised: Option<String>,
    mdns: Option<mdns::Mdns>,
    /// This device left a group and some members have not heard it yet (see farewell.rs).
    parting: Option<Parting>,
}

pub struct App {
    st: Mutex<State>,
    events: broadcast::Sender<Arc<str>>,
    pub identity_dir: PathBuf,
    pub test_lan: Option<PathBuf>,
    started: Instant,
    /// S6: peers, sync, catalogs, state, serving, transfers.
    pub mesh: mesh::Mesh,
    /// pair/1 failures per remote IP (S5 review L7).
    pair_ip: Mutex<HashMap<std::net::IpAddr, Vec<u64>>>,
    /// S7: keys and firmware vault.
    pub vault: crate::vault::Vault,
    /// The wrap key from the handshake (to save the secrets file again when the vault key is created).
    pub wrap_key: Option<zeroize::Zeroizing<[u8; 32]>>,
}

/// pair/1 attempts from one IP that end before binding: at most this many per minute, then refused for a minute.
pub const PAIR_IP_FAILS: usize = 5;
const PAIR_IP_WINDOW_MS: u64 = 60_000;

#[derive(Debug)]
pub struct CallError {
    pub code: &'static str,
    pub message: String,
}

fn err(code: &'static str, message: impl Into<String>) -> CallError {
    CallError { code, message: message.into() }
}

impl From<emu_core::Error> for CallError {
    fn from(e: emu_core::Error) -> Self {
        CallError { code: e.code(), message: e.to_string() }
    }
}

pub fn wall_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn default_platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        "android" => "android",
        "ios" => "ios",
        _ => "linux",
    }
}

impl App {
    pub fn open(args: &Args, test_lan: Option<PathBuf>, wrap_key: Option<&[u8; 32]>) -> App {
        let identity_dir = args.config_dir.join("identity");
        let (events, _) = broadcast::channel(256);
        let mut lock_reason = None;
        let (identity, device_id, box_pub) = match identity::load_or_create(&identity_dir, wrap_key) {
            Ok((Loaded::Ready(id), created)) => {
                if created {
                    log::line("info", &format!("created device identity {}", id.device_id()));
                }
                let (d, b) = (id.device_id(), id.box_pub());
                (Some(Arc::new(id)), d, b)
            }
            Ok((Loaded::Locked { device_id, box_pub }, _)) => {
                lock_reason = Some("wrapped");
                log::line("warn", "device secrets are wrapped and no usable wrap key was given: locked");
                (None, device_id, box_pub)
            }
            Err(e) => {
                lock_reason = Some(if matches!(e, emu_core::Error::Corrupt(_)) { "corrupt" } else { "unreadable" });
                log::line("error", &format!("device secrets file cannot be used ({e}); it was left untouched: locked"));
                (None, String::new(), String::new())
            }
        };
        // Profile: keep the stored one; fill from args on first run.
        let mut profile = Profile::load(&identity_dir).ok().flatten().unwrap_or_else(|| Profile {
            schema_version: 1,
            name: args.name.clone().filter(|n| identity::valid_name(n)).unwrap_or_else(|| "This device".into()),
            platform: args.platform.clone().unwrap_or_else(|| default_platform().into()),
            kind: args.kind.clone().unwrap_or_else(|| "desktop".into()),
        });
        if profile.validate().is_err() {
            profile.platform = default_platform().into();
            profile.kind = "desktop".into();
        }
        if identity.is_some() && profile.validate().is_ok() {
            let _ = profile.save(&identity_dir);
        }
        let mut clock = Clock::new(if device_id.is_empty() { "x" } else { &device_id });
        let group = if identity.is_some() { load_group(&identity_dir) } else { None };
        let parting = if identity.is_some() { farewell::load(&identity_dir) } else { None };
        if let Some(h) = group.as_ref().and_then(|g| g.max_hlc()) {
            let _ = clock.observe(h, u64::MAX / 2);
        }
        let st = State {
            identity: identity.clone(),
            device_id,
            box_pub,
            locked: identity.is_none(),
            lock_reason,
            profile,
            group,
            clock,
            limiter: Limiter::default(),
            new: None,
            new_refreshes: 0,
            member: None,
            member_gen: 0,
            role: Role::None,
            n_conns: HashMap::new(),
            a_conn: None,
            next_conn: 1,
            endpoint: None,
            my_addrs: vec![],
            advertised: None,
            mdns: None,
            parting,
        };
        let test = if test_lan.is_some() { mesh::TestOpts::from_env() } else { mesh::TestOpts::default() };
        let mesh = mesh::Mesh::open(&args.config_dir, test);
        let vault = crate::vault::Vault::open(&args.config_dir);
        let wrap_key = wrap_key.map(|k| zeroize::Zeroizing::new(*k));
        App { st: Mutex::new(st), events, identity_dir, test_lan, started: Instant::now(), mesh, pair_ip: Mutex::new(HashMap::new()), vault, wrap_key }
    }

    pub fn lock(&self) -> MutexGuard<'_, State> {
        self.st.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn mono(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    pub fn is_locked(&self) -> bool {
        self.lock().locked
    }

    pub fn device_id(&self) -> String {
        self.lock().device_id.clone()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Arc<str>> {
        self.events.subscribe()
    }

    pub fn emit(&self, event: &str, data: Value) {
        if event == "group.changed" || event == "group.removed" {
            self.mesh.wake.notify_one();
            self.vault.wake.notify_one();
        }
        let line = json!({ "event": event, "data": data }).to_string();
        let _ = self.events.send(Arc::from(line.as_str()));
    }

    /// Wall clock for HLC stamps of state ops (test mode may shift it with EMU_NETD_TEST_CLOCK_OFFSET_MS).
    pub fn hlc_wall(&self) -> u64 {
        (wall_ms() as i64).saturating_add(self.mesh.test.clock_offset_ms).max(0) as u64
    }

    /// Group ops received over sync/1: merge, save, observe their HLCs, tell Node. Returns how many were new. The merge
    /// (which evaluates the whole log) runs on a copy without holding the main lock; if the group changed meanwhile it
    /// is done again under the lock.
    pub fn merge_group_ops(&self, ops: Vec<emu_core::group::GroupOp>) -> usize {
        let wall = wall_ms();
        let Some(mut copy) = self.lock().group.clone() else { return 0 };
        let stamp = |g: &Group| (g.group_id().to_string(), g.ops().len(), g.pending_count(), g.heads().to_vec());
        let before_stamp = stamp(&copy);
        let mut before: std::collections::HashSet<String> = copy.removed().into_iter().collect();
        let (mut added, mut refused) = copy.merge(&ops, Some(wall));
        if added == 0 && copy.pending_count() == before_stamp.2 {
            if refused > 0 {
                log::line("warn", &format!("{refused} group ops from a peer were refused"));
            }
            return 0;
        }
        let mut st = self.lock();
        let Some(g) = st.group.as_mut() else { return 0 };
        if stamp(g) == before_stamp {
            *g = copy;
        } else {
            before = g.removed().into_iter().collect();
            let before_len = g.ops().len();
            refused = g.merge(&ops, Some(wall)).1;
            added = g.ops().len() - before_len;
        }
        if refused > 0 {
            log::line("warn", &format!("{refused} group ops from a peer were refused"));
        }
        if added == 0 {
            return 0;
        }
        if let Some(h) = st.group.as_ref().and_then(|g| g.max_hlc()).cloned() {
            let _ = st.clock.observe(&h, wall);
        }
        let me = st.device_id.clone();
        let g = st.group.as_ref().unwrap();
        let newly_removed: Vec<String> = g.removed().into_iter().filter(|d| !before.contains(d)).collect();
        let still_member = g.is_member(&me);
        self.save_group(&st);
        for d in &newly_removed {
            self.emit("group.removed", json!({ "deviceId": d, "by": null, "at": wall, "me": *d == me }));
        }
        if !still_member {
            log::line("info", "this device was removed from its group");
        }
        self.emit("group.changed", Self::group_state(&st, false));
        added
    }

    /// Record the end of a pair/1 connection from `ip` that never bound (refused, timed out, wrong code).
    pub fn pair_ip_failed(&self, ip: std::net::IpAddr) {
        let now = self.mono();
        let mut m = self.pair_ip.lock().unwrap_or_else(|p| p.into_inner());
        if m.len() > 4096 {
            m.retain(|_, v| v.last().is_some_and(|t| now.saturating_sub(*t) < PAIR_IP_WINDOW_MS));
        }
        let v = m.entry(ip).or_default();
        v.retain(|t| now.saturating_sub(*t) < PAIR_IP_WINDOW_MS);
        v.push(now);
    }

    /// Too many failed pair/1 attempts from `ip` in the last minute?
    pub fn pair_ip_blocked(&self, ip: std::net::IpAddr) -> bool {
        let now = self.mono();
        let m = self.pair_ip.lock().unwrap_or_else(|p| p.into_inner());
        m.get(&ip).is_some_and(|v| v.iter().filter(|t| now.saturating_sub(**t) < PAIR_IP_WINDOW_MS).count() >= PAIR_IP_FAILS)
    }

    /// Did pair/1 connection `conn` get past the pre-binding stages (SAS shown or later)?
    pub fn pair_conn_bound(&self, conn: u64) -> bool {
        let st = self.lock();
        st.new.as_ref().is_some_and(|ns| ns.active_conn() == Some(conn) && matches!(ns.phase(), Phase::Sas | Phase::ConfirmedHere | Phase::Done))
    }

    pub fn log(&self, level: &str, msg: &str) {
        let clean = log::line(level, msg);
        self.emit("netd.log", json!({ "level": level, "message": clean }));
    }

    pub async fn shutdown(&self) {
        mesh::save_dirty(self);
        let ep = {
            let mut st = self.lock();
            if let Some(m) = st.mdns.take() {
                m.shutdown();
            }
            st.endpoint.take()
        };
        if let Some(dir) = &self.test_lan {
            let (id, addrs) = {
                let st = self.lock();
                (st.device_id.clone(), st.my_addrs.clone())
            };
            testlan::write(dir, &id, &addrs, None);
        }
        if let Some(ep) = ep {
            ep.close().await;
        }
    }

    // ---------------------------------------------------------------------------------------------------------------
    // helpers

    fn me_record(st: &State) -> DeviceRecord {
        DeviceRecord {
            device_id: st.device_id.clone(),
            box_pub: st.box_pub.clone(),
            name: st.profile.name.clone(),
            platform: st.profile.platform.clone(),
            kind: st.profile.kind.clone(),
            created_at: st
                .group
                .as_ref()
                .and_then(|g| g.member(&st.device_id).map(|m| m.created_at))
                .unwrap_or_else(wall_ms),
        }
    }

    fn save_group(&self, st: &State) {
        let path = self.identity_dir.join("group.json");
        match &st.group {
            Some(g) => {
                let bytes = serde_json::to_vec_pretty(&g.to_state()).unwrap_or_default();
                if let Err(e) = identity::write_private_file(&path, &bytes) {
                    log::line("error", &format!("cannot save group: {e}"));
                }
            }
            None => {
                let _ = std::fs::remove_file(&path);
            }
        }
    }

    fn group_state(st: &State, with_ops: bool) -> Value {
        match &st.group {
            Some(g) => {
                let mut v = json!({
                    "inGroup": true,
                    "groupId": g.group_id(),
                    "groupName": g.group_name(),
                    "members": g.members(),
                    "removed": g.removed(),
                    "me": st.device_id,
                });
                if with_ops {
                    v["ops"] = serde_json::to_value(g.ops()).unwrap_or(Value::Null);
                }
                v
            }
            None => json!({ "inGroup": false, "members": [], "removed": [], "me": st.device_id }),
        }
    }

    fn pair_view(&self, st: &State) -> PairView {
        match st.role {
            Role::New => match &st.new {
                Some(ns) => {
                    let mut v = ns.view();
                    if ns.mode() == Mode::Qr && matches!(ns.phase(), Phase::Waiting | Phase::Busy) {
                        if let Some(text) = ns.qr_text() {
                            v.qr_svg = qr_svg(&text);
                            if self.test_lan.is_some() {
                                v.qr_text = Some(text);
                            }
                        }
                    }
                    if ns.phase() == Phase::LockedOut || st.limiter.locked(self.mono()) {
                        v.phase = Phase::LockedOut;
                    }
                    v
                }
                None => PairView::idle("new"),
            },
            Role::Member => st.member.as_ref().map(|m| m.view()).unwrap_or_else(|| PairView::idle("member")),
            Role::None => PairView::idle(if st.group.is_some() { "member" } else { "new" }),
        }
    }

    fn emit_pair(&self, st: &State) {
        self.emit("pair.state", serde_json::to_value(self.pair_view(st)).unwrap_or(Value::Null));
    }

    /// Keep the LAN advert (mDNS or test dir) in step with the open code session.
    fn update_advert(&self, st: &mut State) {
        let want = st.new.as_ref().filter(|n| n.mode() == Mode::Code && n.is_open()).map(|n| n.session_id().to_string());
        if want == st.advertised {
            return;
        }
        let session = want.as_ref().map(|sid| testlan::Session {
            session_id: sid.clone(),
            device_id: st.device_id.clone(),
            name: st.profile.name.clone(),
            platform: st.profile.platform.clone(),
            kind: st.profile.kind.clone(),
        });
        if let Some(dir) = &self.test_lan {
            testlan::write(dir, &st.device_id, &st.my_addrs, session.as_ref());
        } else {
            if st.mdns.is_none() && session.is_some() {
                st.mdns = mdns::Mdns::new();
            }
            if let Some(m) = &mut st.mdns {
                m.withdraw();
                if let Some(s) = &session {
                    let port = st.endpoint.as_ref().and_then(|e| e.bound_sockets().first().map(|a| a.port())).unwrap_or(0);
                    if let Err(e) = m.advertise(s, port) {
                        log::line("warn", &format!("mDNS advert failed: {e}"));
                    }
                }
            }
        }
        st.advertised = want;
    }

    pub fn apply_n_outs(&self, st: &mut State, outs: Vec<NOut>) {
        for o in outs {
            match o {
                NOut::Send(c, f) => {
                    if let Some(tx) = st.n_conns.get(&c) {
                        let _ = tx.send(ConnCmd::Send(f));
                    }
                }
                NOut::Close(c) => {
                    if let Some(tx) = st.n_conns.remove(&c) {
                        let _ = tx.send(ConnCmd::Close);
                    }
                }
                NOut::Joined(g) => {
                    if let Some(h) = g.max_hlc() {
                        let _ = st.clock.observe(h, wall_ms());
                    }
                    // Joined the group it once left: its new log holds the leave, nothing more to tell.
                    if st.parting.as_ref().is_some_and(|p| p.group_id == g.group_id()) {
                        st.parting = None;
                        farewell::save(&self.identity_dir, None);
                    }
                    st.group = Some(*g);
                    self.save_group(st);
                    log::line("info", "this device joined a device group");
                    self.emit("group.changed", Self::group_state(st, false));
                }
            }
        }
        self.update_advert(st);
    }

    pub fn apply_a_outs(&self, st: &mut State, outs: Vec<AOut>) {
        let mut q: std::collections::VecDeque<AOut> = outs.into();
        while let Some(o) = q.pop_front() {
            match o {
                AOut::Send(f) => {
                    if let Some(tx) = &st.a_conn {
                        let _ = tx.send(ConnCmd::Send(f));
                    }
                }
                AOut::Close => {
                    if let Some(tx) = st.a_conn.take() {
                        let _ = tx.send(ConnCmd::Close);
                    }
                }
                AOut::NeedAdmit(rec) => {
                    let wall = wall_ms();
                    let State { identity, group, clock, member, .. } = &mut *st;
                    let (Some(id), Some(g), Some(ms)) = (identity.as_ref(), group.as_mut(), member.as_mut()) else { continue };
                    match g.add(id, clock, wall, rec) {
                        Ok(_) => {
                            let ops = g.ops().to_vec();
                            q.extend(ms.admit(ops));
                            self.save_group(st);
                        }
                        Err(e) => {
                            log::line("warn", &format!("could not add the device: {e}"));
                            q.extend(ms.cancel());
                        }
                    }
                }
                AOut::Added(rec) => {
                    log::line("info", &format!("added device {}", rec.device_id));
                    self.emit("group.added", json!({ "device": rec, "by": st.device_id, "at": wall_ms() }));
                    self.emit("group.changed", Self::group_state(st, false));
                }
            }
        }
    }

    // ---------------------------------------------------------------------------------------------------------------
    // pair/1 connection hooks (called by net.rs)

    /// Incoming pair/1 connection: `Ok(conn id)` or the refuse reason.
    pub fn n_connect(&self, remote: &str, tx: mpsc::UnboundedSender<ConnCmd>) -> Result<u64, &'static str> {
        let mono = self.mono();
        let mut st = self.lock();
        if st.limiter.locked(mono) {
            return Err("locked-out");
        }
        let id = st.next_conn;
        st.next_conn += 1;
        let r = match st.new.as_mut() {
            Some(ns) => ns.on_connect(id, remote, mono),
            None => Err("no-session"),
        };
        if r.is_ok() {
            st.n_conns.insert(id, tx);
        }
        r.map(|_| id)
    }

    pub fn n_frame(&self, conn: u64, frame: pair::Frame) {
        let (mono, wall) = (self.mono(), wall_ms());
        let mut st = self.lock();
        let State { new, limiter, .. } = &mut *st;
        let Some(ns) = new.as_mut() else { return };
        let outs = ns.on_frame(conn, frame, mono, wall, limiter);
        self.apply_n_outs(&mut st, outs);
        self.emit_pair(&st);
    }

    pub fn n_closed(&self, conn: u64) {
        let mut st = self.lock();
        st.n_conns.remove(&conn);
        if let Some(ns) = st.new.as_mut() {
            ns.on_closed(conn);
        }
        self.update_advert(&mut st);
        self.emit_pair(&st);
    }

    /// Member-side connection is up: returns false if the session is gone (stale task).
    pub fn a_started(&self, gen: u64, tx: mpsc::UnboundedSender<ConnCmd>) -> bool {
        let mut st = self.lock();
        if st.member_gen != gen || st.member.as_ref().is_none_or(|m| !m.is_open()) {
            return false;
        }
        st.a_conn = Some(tx);
        let outs = st.member.as_mut().unwrap().start();
        self.apply_a_outs(&mut st, outs);
        self.emit_pair(&st);
        true
    }

    pub fn a_frame(&self, gen: u64, frame: pair::Frame) {
        let mut st = self.lock();
        if st.member_gen != gen {
            return;
        }
        let Some(ms) = st.member.as_mut() else { return };
        let outs = ms.on_frame(frame);
        self.apply_a_outs(&mut st, outs);
        self.emit_pair(&st);
    }

    pub fn a_closed(&self, gen: u64, refuse: Option<String>) {
        let mut st = self.lock();
        if st.member_gen != gen {
            return;
        }
        st.a_conn = None;
        if let Some(ms) = st.member.as_mut() {
            if ms.is_open() {
                if let Some(reason) = refuse {
                    let _ = ms.on_frame(pair::Frame::Refuse { reason });
                } else {
                    ms.on_closed();
                }
            }
        }
        self.emit_pair(&st);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // control methods

    pub fn call(self: &Arc<Self>, method: &str, params: &Value) -> Result<Value, CallError> {
        let p = |k: &str| params.get(k);
        let s = |k: &str| p(k).and_then(|v| v.as_str());
        match method {
            "identity.get" => {
                let st = self.lock();
                let info = identity::file_info(&self.identity_dir);
                Ok(json!({
                    "deviceId": st.device_id,
                    "boxPub": st.box_pub,
                    "profile": st.profile,
                    "locked": st.locked,
                    "lockReason": st.lock_reason,
                    "wrapped": info.as_ref().map(|i| i.wrapped).unwrap_or(false),
                    "keyFileMode": info.and_then(|i| i.key_file_mode),
                }))
            }
            "pair.status" => {
                let st = self.lock();
                Ok(serde_json::to_value(self.pair_view(&st)).unwrap_or(Value::Null))
            }
            _ if self.is_locked() => Err(err("locked", "device secrets are locked")),
            m if mesh::handles(m) => mesh::call(self, m, params),
            m if crate::vault::handles(m) => crate::vault::call(self, m, params),
            "identity.setProfile" => {
                let mut st = self.lock();
                let mut prof = st.profile.clone();
                if let Some(n) = s("name") {
                    prof.name = n.trim().to_string();
                }
                if let Some(k) = s("kind") {
                    prof.kind = k.to_string();
                }
                prof.validate()?;
                prof.save(&self.identity_dir)?;
                st.profile = prof.clone();
                if st.group.as_ref().is_some_and(|g| g.is_member(&st.device_id)) {
                    let rec = Self::me_record(&st);
                    let wall = wall_ms();
                    let State { identity, group, clock, .. } = &mut *st;
                    group.as_mut().unwrap().rename_device(identity.as_ref().unwrap(), clock, wall, rec)?;
                    self.save_group(&st);
                    self.emit("group.changed", Self::group_state(&st, false));
                }
                Ok(serde_json::to_value(prof).unwrap_or(Value::Null))
            }
            "group.state" => {
                let st = self.lock();
                Ok(Self::group_state(&st, p("ops").and_then(|v| v.as_bool()).unwrap_or(false)))
            }
            "group.create" => {
                let name = s("groupName").unwrap_or("My devices").trim().to_string();
                let mut st = self.lock();
                if st.group.is_some() {
                    return Err(err("already_in_group", "this device is already in a group"));
                }
                if !identity::valid_name(&name) {
                    return Err(err("bad_request", "group name must be 1..40 characters"));
                }
                let me = Self::me_record(&st);
                let wall = wall_ms();
                let State { identity, clock, .. } = &mut *st;
                let g = Group::create(identity.as_ref().unwrap(), me, &name, clock, wall)?;
                st.group = Some(g);
                // A device in a group does not offer itself for pairing.
                if let Some(ns) = st.new.as_mut() {
                    let outs = ns.cancel();
                    self.apply_n_outs(&mut st, outs);
                }
                self.save_group(&st);
                log::line("info", "created a device group");
                let v = Self::group_state(&st, false);
                self.emit("group.changed", v.clone());
                self.emit_pair(&st);
                Ok(v)
            }
            "group.remove" => {
                let target = s("deviceId").ok_or_else(|| err("bad_request", "deviceId required"))?.to_string();
                let cutoff = s("cutoffHlc").map(str::to_string);
                let mut st = self.lock();
                if st.group.is_none() {
                    return Err(err("not_in_group", "this device is not in a group"));
                }
                if target == st.device_id {
                    drop(st);
                    return self.call("group.leave", &Value::Null);
                }
                let wall = wall_ms();
                let State { identity, group, clock, .. } = &mut *st;
                group.as_mut().unwrap().remove(identity.as_ref().unwrap(), clock, wall, &target, cutoff)?;
                self.save_group(&st);
                log::line("info", &format!("removed device {target}"));
                self.emit("group.removed", json!({ "deviceId": target, "by": st.device_id, "at": wall, "me": false }));
                let v = Self::group_state(&st, false);
                self.emit("group.changed", v.clone());
                Ok(v)
            }
            "group.addedBy" => {
                let id = s("deviceId").ok_or_else(|| err("bad_request", "deviceId required"))?;
                let st = self.lock();
                let g = st.group.as_ref().ok_or_else(|| err("not_in_group", "this device is not in a group"))?;
                Ok(serde_json::to_value(g.added_by(id)).unwrap_or(Value::Null))
            }
            "group.leave" => {
                let mut st = self.lock();
                if st.group.is_none() {
                    return Ok(json!({ "ok": true }));
                }
                let wall = wall_ms();
                let me = st.device_id.clone();
                let State { identity, group, clock, .. } = &mut *st;
                let g = group.as_mut().unwrap();
                // Sign our own remove, keep it (with its past) for the members still to tell, then forget the group.
                // Members keep dialling this device; farewell.rs answers them with the leave (see net.rs).
                let mut parting = None;
                if g.is_member(&me) {
                    let tell: Vec<String> = g.members().into_iter().map(|m| m.device_id).filter(|d| *d != me).collect();
                    match g.leave(identity.as_ref().unwrap(), clock, wall) {
                        Ok(_) => parting = Some(Parting { group_id: g.group_id().to_string(), ops: g.removal_proof(&me), tell }),
                        Err(e) => {
                            log::line("warn", &format!("could not sign the leave: {e}"));
                        }
                    }
                }
                if let Some(p) = parting {
                    farewell::save(&self.identity_dir, Some(&p));
                    st.parting = (!p.tell.is_empty()).then_some(p);
                }
                st.group = None;
                self.save_group(&st);
                log::line("info", "this device left its group");
                // S7: the vault belongs to the group; leaving empties it (keys installed in Ryujinx stay).
                self.vault.wipe();
                self.emit("group.removed", json!({ "deviceId": me, "by": me, "at": wall, "me": true }));
                self.emit("group.changed", Self::group_state(&st, false));
                Ok(json!({ "ok": true }))
            }
            "pair.start" => {
                let mode = match s("mode") {
                    Some("qr") | None => Mode::Qr,
                    Some("code") => Mode::Code,
                    _ => return Err(err("bad_request", "mode must be qr or code")),
                };
                let mono = self.mono();
                let mut st = self.lock();
                if st.group.is_some() {
                    return Err(err("already_in_group", "this device is already in a group"));
                }
                self.cancel_all(&mut st);
                let ns = NewSession::start(mode, Self::me_record(&st), st.my_addrs.clone(), mono, wall_ms(), &st.limiter)
                    .map_err(|e| if e.to_string().contains("locked-out") { err("locked_out", "too many wrong codes; try again later") } else { e.into() })?;
                st.new = Some(ns);
                st.new_refreshes = 0;
                st.role = Role::New;
                self.update_advert(&mut st);
                self.emit_pair(&st);
                Ok(serde_json::to_value(self.pair_view(&st)).unwrap_or(Value::Null))
            }
            "pair.cancel" => {
                let mut st = self.lock();
                self.cancel_all(&mut st);
                self.update_advert(&mut st);
                self.emit_pair(&st);
                Ok(serde_json::to_value(self.pair_view(&st)).unwrap_or(Value::Null))
            }
            "pair.decide" => {
                let accept = p("accept").and_then(|v| v.as_bool()).ok_or_else(|| err("bad_request", "accept required"))?;
                let mut st = self.lock();
                match st.role {
                    Role::New => {
                        if let Some(ns) = st.new.as_mut() {
                            let outs = ns.decide(accept);
                            self.apply_n_outs(&mut st, outs);
                        }
                    }
                    Role::Member => {
                        if let Some(ms) = st.member.as_mut() {
                            let outs = ms.decide(accept);
                            self.apply_a_outs(&mut st, outs);
                        }
                    }
                    Role::None => return Err(err("no_session", "no pairing in progress")),
                }
                self.emit_pair(&st);
                Ok(serde_json::to_value(self.pair_view(&st)).unwrap_or(Value::Null))
            }
            "pair.scan" => {
                let text = s("qrText").ok_or_else(|| err("bad_request", "qrText required"))?;
                let qr = PairQr::parse(text, wall_ms() / 1000).map_err(|e| err("bad_qr", e.to_string()))?;
                if qr.in_group {
                    return Err(err("bad_qr", "that device already belongs to a group"));
                }
                let mono = self.mono();
                let mut st = self.lock();
                let info = Self::group_info(&st)?;
                self.cancel_all(&mut st);
                let ms = MemberSession::from_qr(&qr, Self::me_record(&st), info, mono)?;
                self.begin_member(&mut st, ms, qr.device_id.clone(), qr.addrs.clone());
                Ok(serde_json::to_value(self.pair_view(&st)).unwrap_or(Value::Null))
            }
            "pair.lanSessions" => {
                let me = self.device_id();
                let list = self.lan_sessions();
                Ok(Value::Array(
                    list.into_iter()
                        .filter(|l| l.session.device_id != me)
                        .map(|l| json!({ "sessionId": l.session.session_id, "deviceId": l.session.device_id, "name": l.session.name, "platform": l.session.platform, "kind": l.session.kind }))
                        .collect(),
                ))
            }
            "pair.enterCode" => {
                let sid = s("sessionId").ok_or_else(|| err("bad_request", "sessionId required"))?.to_string();
                let code: String = s("code").ok_or_else(|| err("bad_request", "code required"))?.chars().filter(|c| !c.is_whitespace()).collect();
                let lan = self.lan_sessions().into_iter().find(|l| l.session.session_id == sid).ok_or_else(|| err("not_found", "that pairing session is no longer on the network"))?;
                let mono = self.mono();
                let mut st = self.lock();
                let info = Self::group_info(&st)?;
                self.cancel_all(&mut st);
                let ms = MemberSession::from_code(&lan.session.device_id, &lan.session.name, &sid, &code, Self::me_record(&st), info, mono)?;
                self.begin_member(&mut st, ms, lan.session.device_id.clone(), lan.addrs.clone());
                Ok(serde_json::to_value(self.pair_view(&st)).unwrap_or(Value::Null))
            }
            _ => Err(err("unknown_method", format!("unknown method {method}"))),
        }
    }

    fn group_info(st: &State) -> Result<GroupInfo, CallError> {
        let g = st.group.as_ref().ok_or_else(|| err("not_in_group", "start My devices first"))?;
        if !g.is_member(&st.device_id) {
            return Err(err("not_in_group", "this device is not a member"));
        }
        if st.endpoint.is_none() {
            return Err(err("network_unavailable", "the network endpoint is not running"));
        }
        Ok(GroupInfo { group_id: g.group_id().into(), group_name: g.group_name().into(), member_count: g.members().len() as u32 })
    }

    fn cancel_all(&self, st: &mut State) {
        if let Some(ns) = st.new.as_mut() {
            let outs = ns.cancel();
            self.apply_n_outs(st, outs);
        }
        if let Some(ms) = st.member.as_mut() {
            let outs = ms.cancel();
            self.apply_a_outs(st, outs);
        }
        st.new = None;
        st.member = None;
        st.role = Role::None;
    }

    fn begin_member(self: &Arc<Self>, st: &mut State, ms: MemberSession, n_id: String, addrs: Vec<String>) {
        st.member_gen += 1;
        st.member = Some(ms);
        st.role = Role::Member;
        let gen = st.member_gen;
        self.emit_pair(st);
        tokio::spawn(net::member_connect(self.clone(), gen, n_id, addrs));
    }

    fn lan_sessions(&self) -> Vec<testlan::LanEntry> {
        if let Some(dir) = &self.test_lan {
            return testlan::read_all(dir);
        }
        let mut st = self.lock();
        if st.mdns.is_none() {
            st.mdns = mdns::Mdns::new();
        }
        match &mut st.mdns {
            Some(m) => m.sessions(),
            None => vec![],
        }
    }

    /// Periodic work: session expiry, QR/code refresh, handshake timeouts.
    fn tick(&self) {
        let mono = self.mono();
        let mut st = self.lock();
        let mut changed = false;
        if let Some(ns) = st.new.as_mut() {
            let before = ns.phase();
            let outs = ns.tick(mono);
            let after = ns.phase();
            let mode = ns.mode();
            changed |= before != after || !outs.is_empty();
            self.apply_n_outs(&mut st, outs);
            if before == Phase::Waiting && after == Phase::Expired && st.new_refreshes < MAX_REFRESHES && st.group.is_none() {
                if let Ok(fresh) = NewSession::start(mode, Self::me_record(&st), st.my_addrs.clone(), mono, wall_ms(), &st.limiter) {
                    st.new = Some(fresh);
                    st.new_refreshes += 1;
                }
            }
            if st.new.as_ref().is_some_and(|n| n.phase() == Phase::LockedOut) && !st.limiter.locked(mono) {
                // Lockout over: offer a fresh session in the same mode.
                if let Ok(fresh) = NewSession::start(mode, Self::me_record(&st), st.my_addrs.clone(), mono, wall_ms(), &st.limiter) {
                    st.new = Some(fresh);
                    changed = true;
                }
            }
            self.update_advert(&mut st);
        }
        if let Some(ms) = st.member.as_mut() {
            let before = ms.phase();
            let outs = ms.tick(mono);
            changed |= before != ms.phase();
            self.apply_a_outs(&mut st, outs);
        }
        if changed {
            self.emit_pair(&st);
        }
    }

    pub fn set_endpoint(&self, ep: iroh::Endpoint, addrs: Vec<String>) {
        let mut st = self.lock();
        st.endpoint = Some(ep);
        st.my_addrs = addrs;
        if let Some(dir) = &self.test_lan {
            testlan::write(dir, &st.device_id, &st.my_addrs, None);
        }
    }

    /// Is `device_id` a current member (for ALPN gating)?
    pub fn is_member(&self, device_id: &str) -> bool {
        let st = self.lock();
        st.group.as_ref().is_some_and(|g| g.is_member(device_id) && g.is_member(&st.device_id))
    }

    /// A member of the group this device left that has not been told yet: the leave to send it.
    pub fn parting_for(&self, device_id: &str) -> Option<Parting> {
        let st = self.lock();
        st.parting.as_ref().filter(|p| p.tell.iter().any(|d| d == device_id)).cloned()
    }

    /// `device_id` got the leave.
    pub fn parting_told(&self, device_id: &str) {
        let mut st = self.lock();
        if let Some(p) = st.parting.as_mut() {
            p.tell.retain(|d| d != device_id);
            farewell::save(&self.identity_dir, Some(p));
            if p.tell.is_empty() {
                st.parting = None;
            }
        }
    }

    /// For a device our group removed (and only while this device is a member): the signed ops that prove the
    /// removal, so it can learn it was removed. Empty for anyone else.
    pub fn removal_proof(&self, device_id: &str) -> Vec<emu_core::group::GroupOp> {
        let st = self.lock();
        match &st.group {
            Some(g) if st.identity.is_some() && g.is_member(&st.device_id) && device_id != st.device_id => g.removal_proof(device_id),
            _ => vec![],
        }
    }
}

pub async fn ticker(app: Arc<App>) {
    let mut iv = tokio::time::interval(Duration::from_millis(500));
    loop {
        iv.tick().await;
        app.tick();
    }
}

fn load_group(dir: &std::path::Path) -> Option<Group> {
    let path = dir.join("group.json");
    let raw = std::fs::read(&path).ok()?;
    let parsed = serde_json::from_slice::<GroupState>(&raw).map_err(|_| emu_core::Error::Invalid("bad group.json".into())).and_then(|s| Group::from_state(&s));
    match parsed {
        Ok(g) => Some(g),
        Err(e) => {
            // Keep the bad file for inspection; never silently overwrite it.
            let bad = dir.join(format!("group.json.bad-{}", wall_ms()));
            let _ = std::fs::rename(&path, &bad);
            log::line("error", &format!("group.json could not be used ({e}); moved aside"));
            None
        }
    }
}

fn qr_svg(text: &str) -> Option<String> {
    let code = qrcode::QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::M).ok()?;
    Some(
        code.render::<qrcode::render::svg::Color>()
            .min_dimensions(360, 360)
            .quiet_zone(true)
            .dark_color(qrcode::render::svg::Color("#000000"))
            .light_color(qrcode::render::svg::Color("#ffffff"))
            .build(),
    )
}
