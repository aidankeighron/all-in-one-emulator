//! Pairing: QR text, session state machines for the new device (N) and the member (A), SAS, session label,
//! SPAKE2 with explicit key confirmation, attempt limits. Pure: inputs are frames, user decisions and injected times;
//! outputs are frames to send and state for the UI. No I/O.
//!
//! Flow A (QR): A scans N's QR (holds N's device id and a 128-bit secret `s`), connects to N over `emumenu/pair/1`
//! (the transport authenticates N's key), sends `hello` with `proof = HMAC(s, "pair-hello"||aId||nId||nonceA)`.
//! Flow B (code): A picks N's session from the LAN list and types N's 8-digit code; both run SPAKE2 (A = side A,
//! identities aId and nId, password = code), then exchange `pake-confirm` MACs over the transcript hash; then `hello`
//! without proof. In both flows N replies `challenge`, both show the SAS (6 digits), each side sends `decision` with a
//! MAC, A signs an `add` op and sends the whole log in `admit`, N verifies it and answers `done`.
//!
//! Concatenation (`||`) is plain: ids are the 52-char base32 strings, nonces the raw 16 bytes, all fixed length.
//! `k` = `s` (QR) or the SPAKE2 key (code).

use crate::group::{DeviceRecord, Group, GroupOp};
use crate::{b32, b64u_decode, b64u_encode, identity, random_array, sha256, Error, Result};
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use spake2::{Ed25519Group, Identity as SpakeId, Password, Spake2};
use std::collections::VecDeque;
use std::fmt;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

pub const ALPN: &[u8] = b"emumenu/pair/1";
/// A pairing session lasts 5 minutes (the UI then opens a fresh one).
pub const SESSION_MS: u64 = 5 * 60 * 1000;
/// A connection must get through the unauthenticated stages (PAKE / hello) within this time.
pub const HANDSHAKE_MS: u64 = 15 * 1000;
/// QR mode: the member's `hello` is its first frame, so a connection that sends nothing is dropped sooner (S5 review L7).
pub const QR_HELLO_MS: u64 = 5 * 1000;
pub const CODE_ATTEMPTS: u32 = 3;
pub const LOCKOUT_FAILURES: usize = 10;
pub const LOCKOUT_WINDOW_MS: u64 = 10 * 60 * 1000;
pub const LOCKOUT_MS: u64 = 10 * 60 * 1000;
const QR_MAX_LEN: usize = 1200;

type HmacSha256 = Hmac<Sha256>;

fn hmac(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut m = <HmacSha256 as KeyInit>::new_from_slice(key).expect("hmac takes any key length");
    for p in parts {
        m.update(p);
    }
    m.finalize().into_bytes().into()
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && bool::from(a.ct_eq(b))
}

fn hkdf(k: &[u8], info: &[&[u8]], out: &mut [u8]) {
    let info: Vec<u8> = info.concat();
    Hkdf::<Sha256>::new(None, k).expand(&info, out).expect("short hkdf output");
}

/// Short authentication string: first 20 bits of HKDF(k, "sas"||aId||nId||nonceA||nonceN) mod 10^6, "ddd ddd".
pub fn sas(k: &[u8], a_id: &str, n_id: &str, nonce_a: &[u8], nonce_n: &[u8]) -> String {
    let mut out = [0u8; 4];
    hkdf(k, &[b"sas", a_id.as_bytes(), n_id.as_bytes(), nonce_a, nonce_n], &mut out);
    let v = (u32::from_be_bytes(out) >> 12) % 1_000_000;
    let s = format!("{v:06}");
    format!("{} {}", &s[..3], &s[3..])
}

/// Two words from the fixed list, indices from HKDF(s, "label").
pub fn session_label(s: &[u8]) -> String {
    let mut out = [0u8; 2];
    hkdf(s, &[b"label"], &mut out);
    format!("{} {}", crate::wordlist::WORDS[out[0] as usize], crate::wordlist::WORDS[out[1] as usize])
}

fn hello_proof(s: &[u8], a_id: &str, n_id: &str, nonce_a: &[u8]) -> [u8; 32] {
    hmac(s, &[b"pair-hello", a_id.as_bytes(), n_id.as_bytes(), nonce_a])
}

fn decision_mac(k: &[u8], side: &str, accept: bool, sas: &str) -> [u8; 32] {
    hmac(k, &[b"decide", side.as_bytes(), &[accept as u8], sas.as_bytes()])
}

fn pake_transcript(msg_a: &[u8], msg_b: &[u8], a_id: &str, n_id: &str, session_id: &str) -> [u8; 32] {
    let mut t = Vec::new();
    for p in [msg_a, msg_b, a_id.as_bytes(), n_id.as_bytes(), session_id.as_bytes()] {
        t.extend_from_slice(&(p.len() as u32).to_be_bytes());
        t.extend_from_slice(p);
    }
    sha256(&t)
}

fn confirm_mac(k: &[u8], side: &str, a_id: &str, n_id: &str, th: &[u8]) -> [u8; 32] {
    let label = if side == "A" { &b"confirm-A"[..] } else { &b"confirm-B"[..] };
    hmac(k, &[label, a_id.as_bytes(), n_id.as_bytes(), th])
}

fn new_code() -> Zeroizing<String> {
    loop {
        let v = u32::from_be_bytes(random_array::<4>());
        if v < 4_200_000_000 {
            return Zeroizing::new(format!("{:08}", v % 100_000_000));
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// QR text

/// `emumenu:pair?v=1&g=0|1&id=<deviceId>&s=<b64url 16B>&n=<name urlenc>&addr=<b64url JSON array>&exp=<unix s>`
#[derive(Clone)]
pub struct PairQr {
    pub in_group: bool,
    pub device_id: String,
    pub secret: Zeroizing<[u8; 16]>,
    pub name: String,
    /// Address hints ("ip:port", relay URL), for dialing N.
    pub addrs: Vec<String>,
    /// Unix seconds.
    pub exp: u64,
}

impl fmt::Debug for PairQr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairQr")
            .field("deviceId", &self.device_id)
            .field("name", &self.name)
            .field("exp", &self.exp)
            .field("secret", &"[redacted]")
            .finish()
    }
}

fn pct_encode(s: &str) -> String {
    let mut o = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            o.push(b as char);
        } else {
            o.push_str(&format!("%{b:02X}"));
        }
    }
    o
}

fn pct_decode(s: &str) -> Result<String> {
    let bad = || Error::Invalid("bad percent-encoding".into());
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' => {
                let h = s.get(i + 1..i + 3).ok_or_else(bad)?;
                out.push(u8::from_str_radix(h, 16).map_err(|_| bad())?);
                i += 3;
            }
            c if c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b'~') => {
                out.push(c);
                i += 1;
            }
            _ => return Err(bad()),
        }
    }
    String::from_utf8(out).map_err(|_| bad())
}

impl PairQr {
    pub fn encode(&self) -> String {
        let addr = b64u_encode(&serde_json::to_vec(&self.addrs).expect("strings serialize"));
        format!(
            "emumenu:pair?v=1&g={}&id={}&s={}&n={}&addr={}&exp={}",
            self.in_group as u8,
            self.device_id,
            b64u_encode(self.secret.as_ref()),
            pct_encode(&self.name),
            addr,
            self.exp
        )
    }

    /// Strict parse: exact field set and order, `v=1`, lengths checked, not expired at `now_unix`.
    pub fn parse(text: &str, now_unix: u64) -> Result<PairQr> {
        let bad = |m: &str| Error::Invalid(format!("bad pairing QR: {m}"));
        if text.len() > QR_MAX_LEN {
            return Err(bad("too long"));
        }
        let q = text.strip_prefix("emumenu:pair?").ok_or_else(|| bad("scheme"))?;
        let parts: Vec<(&str, &str)> = q.split('&').map(|kv| kv.split_once('=').unwrap_or((kv, ""))).collect();
        let keys: Vec<&str> = parts.iter().map(|p| p.0).collect();
        if keys.first() != Some(&"v") {
            return Err(bad("missing v"));
        }
        if parts[0].1 != "1" {
            return Err(bad("unknown version"));
        }
        if keys != ["v", "g", "id", "s", "n", "addr", "exp"] {
            return Err(bad("fields"));
        }
        let val = |i: usize| parts[i].1;
        let in_group = match val(1) {
            "0" => false,
            "1" => true,
            _ => return Err(bad("g")),
        };
        let device_id = val(2).to_string();
        if !identity::is_device_id(&device_id) {
            return Err(bad("id"));
        }
        let s = b64u_decode(val(3)).map_err(|_| bad("s"))?;
        let secret: [u8; 16] = s.as_slice().try_into().map_err(|_| bad("s length"))?;
        let name = pct_decode(val(4))?;
        if !identity::valid_name(&name) {
            return Err(bad("n"));
        }
        let addrs: Vec<String> = serde_json::from_slice(&b64u_decode(val(5)).map_err(|_| bad("addr"))?).map_err(|_| bad("addr"))?;
        if addrs.len() > 16 || addrs.iter().any(|a| a.len() > 200) {
            return Err(bad("addr"));
        }
        if val(6).is_empty() || val(6).len() > 12 || !val(6).bytes().all(|c| c.is_ascii_digit()) {
            return Err(bad("exp"));
        }
        let exp: u64 = val(6).parse().map_err(|_| bad("exp"))?;
        if now_unix > exp {
            return Err(Error::Pair("expired".into()));
        }
        Ok(PairQr { in_group, device_id, secret: Zeroizing::new(secret), name, addrs, exp })
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Frames (emumenu/pair/1, sent as wire frames with JSON payloads)

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "t", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum Frame {
    Hello {
        v: u32,
        a: DeviceRecord,
        group_id: String,
        group_name: String,
        member_count: u32,
        nonce_a: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        proof: Option<String>,
    },
    Pake {
        msg: String,
    },
    PakeConfirm {
        mac: String,
    },
    Challenge {
        nonce_n: String,
        n: DeviceRecord,
    },
    Decision {
        accept: bool,
        mac: String,
    },
    Admit {
        ops: Vec<GroupOp>,
    },
    Done {
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Refuse {
        reason: String,
    },
}

impl Frame {
    pub fn kind(&self) -> &'static str {
        match self {
            Frame::Hello { .. } => "hello",
            Frame::Pake { .. } => "pake",
            Frame::PakeConfirm { .. } => "pake-confirm",
            Frame::Challenge { .. } => "challenge",
            Frame::Decision { .. } => "decision",
            Frame::Admit { .. } => "admit",
            Frame::Done { .. } => "done",
            Frame::Refuse { .. } => "refuse",
        }
    }
}

impl fmt::Debug for Frame {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Frame({})", self.kind())
    }
}

fn refuse(reason: &str) -> Frame {
    Frame::Refuse { reason: reason.to_string() }
}

// ---------------------------------------------------------------------------------------------------------------------
// UI view

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Qr,
    Code,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Phase {
    Idle,
    Waiting,
    Busy,
    Sas,
    ConfirmedHere,
    Done,
    Failed,
    Cancelled,
    Expired,
    LockedOut,
}

impl Phase {
    pub fn is_terminal(self) -> bool {
        matches!(self, Phase::Done | Phase::Failed | Phase::Cancelled | Phase::Expired | Phase::LockedOut | Phase::Idle)
    }
}

#[derive(Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PeerView {
    pub device_id: String,
    pub name: String,
    pub platform: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_count: Option<u32>,
}

#[derive(Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PairView {
    pub role: &'static str,
    pub mode: Option<Mode>,
    pub phase: Phase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qr_svg: Option<String>,
    /// Only in test mode (the UI never shows or copies it).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qr_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// Wall-clock ms.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peer: Option<PeerView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sas: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempts_left: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl PairView {
    pub fn idle(role: &'static str) -> PairView {
        PairView {
            role,
            mode: None,
            phase: Phase::Idle,
            session_id: None,
            label: None,
            qr_svg: None,
            qr_text: None,
            code: None,
            expires_at: None,
            peer: None,
            sas: None,
            attempts_left: None,
            message: None,
        }
    }
}

impl fmt::Debug for PairView {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairView")
            .field("role", &self.role)
            .field("mode", &self.mode)
            .field("phase", &self.phase)
            .field("label", &self.label)
            .field("attemptsLeft", &self.attempts_left)
            .finish_non_exhaustive()
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Lockout

/// Failed code attempts across sessions: 10 failures within 10 minutes lock pairing for 10 minutes.
#[derive(Debug, Default, Clone)]
pub struct Limiter {
    failures: VecDeque<u64>,
    locked_until: Option<u64>,
}

impl Limiter {
    pub fn locked(&self, now: u64) -> bool {
        self.locked_until.is_some_and(|t| now < t)
    }
    pub fn locked_until(&self) -> Option<u64> {
        self.locked_until
    }
    /// Record a failure; returns true when this locks pairing.
    pub fn record_failure(&mut self, now: u64) -> bool {
        while self.failures.front().is_some_and(|&t| now.saturating_sub(t) >= LOCKOUT_WINDOW_MS) {
            self.failures.pop_front();
        }
        self.failures.push_back(now);
        if self.failures.len() >= LOCKOUT_FAILURES {
            self.failures.clear();
            self.locked_until = Some(now + LOCKOUT_MS);
            return true;
        }
        false
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// New device (N)

/// What the N session asks the caller to do.
#[allow(clippy::large_enum_variant)]
pub enum NOut {
    Send(u64, Frame),
    Close(u64),
    /// Verified group log that includes this device: store it, the device is now a member.
    Joined(Box<Group>),
}

impl fmt::Debug for NOut {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            NOut::Send(c, fr) => write!(f, "Send({c}, {fr:?})"),
            NOut::Close(c) => write!(f, "Close({c})"),
            NOut::Joined(g) => write!(f, "Joined({})", g.group_id()),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NStage {
    AwaitPake,
    AwaitConfirm,
    AwaitHello,
    Sas,
    Finished,
}

struct NConn {
    id: u64,
    remote: String,
    since: u64,
    stage: NStage,
    k: Option<Zeroizing<Vec<u8>>>,
    nonce_a: Vec<u8>,
    a: Option<DeviceRecord>,
    group_id: String,
    group_name: String,
    member_count: u32,
    sas: Option<String>,
    local: Option<bool>,
    remote_ok: Option<bool>,
}

/// N's pairing session.
pub struct NewSession {
    mode: Mode,
    me: DeviceRecord,
    s: Zeroizing<[u8; 16]>,
    label: String,
    session_id: String,
    code: Option<Zeroizing<String>>,
    attempts_left: u32,
    expires: u64,
    expires_wall_ms: u64,
    addrs: Vec<String>,
    phase: Phase,
    message: Option<String>,
    conn: Option<NConn>,
    /// Peer shown in the UI after a valid hello (kept after the connection ends).
    peer: Option<PeerView>,
}

impl fmt::Debug for NewSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NewSession")
            .field("mode", &self.mode)
            .field("phase", &self.phase)
            .field("label", &self.label)
            .field("sessionId", &self.session_id)
            .field("secrets", &"[redacted]")
            .finish()
    }
}

impl NewSession {
    /// Open a session. `now` is monotonic ms (expiry, limits); `wall_ms` is wall-clock ms (QR `exp`, UI countdown).
    pub fn start(mode: Mode, me: DeviceRecord, addrs: Vec<String>, now: u64, wall_ms: u64, limiter: &Limiter) -> Result<NewSession> {
        if limiter.locked(now) {
            return Err(Error::Pair("locked-out".into()));
        }
        me.validate()?;
        let s = Zeroizing::new(random_array::<16>());
        let label = session_label(s.as_ref());
        Ok(NewSession {
            mode,
            me,
            label,
            s,
            session_id: b32::encode(&random_array::<10>()),
            code: (mode == Mode::Code).then(new_code),
            attempts_left: CODE_ATTEMPTS,
            expires: now + SESSION_MS,
            expires_wall_ms: wall_ms + SESSION_MS,
            addrs,
            phase: Phase::Waiting,
            message: None,
            conn: None,
            peer: None,
        })
    }

    pub fn mode(&self) -> Mode {
        self.mode
    }
    pub fn phase(&self) -> Phase {
        self.phase
    }
    pub fn session_id(&self) -> &str {
        &self.session_id
    }
    pub fn is_open(&self) -> bool {
        !self.phase.is_terminal()
    }
    /// Accepting new pair/1 connections right now (open and nobody bound).
    pub fn accepting(&self) -> bool {
        self.phase == Phase::Waiting && self.conn.is_none()
    }
    pub fn active_conn(&self) -> Option<u64> {
        self.conn.as_ref().map(|c| c.id)
    }

    /// QR text (QR mode only).
    pub fn qr_text(&self) -> Option<String> {
        (self.mode == Mode::Qr).then(|| {
            PairQr {
                in_group: false,
                device_id: self.me.device_id.clone(),
                secret: self.s.clone(),
                name: self.me.name.clone(),
                addrs: self.addrs.clone(),
                exp: self.expires_wall_ms / 1000,
            }
            .encode()
        })
    }

    pub fn view(&self) -> PairView {
        let mut v = PairView::idle("new");
        v.mode = Some(self.mode);
        v.phase = self.phase;
        v.session_id = Some(self.session_id.clone());
        v.label = Some(self.label.clone());
        v.expires_at = Some(self.expires_wall_ms);
        v.message = self.message.clone();
        if self.mode == Mode::Code && matches!(self.phase, Phase::Waiting | Phase::Busy) {
            v.code = self.code.as_ref().map(|c| c.to_string());
            v.attempts_left = Some(self.attempts_left);
        }
        if matches!(self.phase, Phase::Sas | Phase::ConfirmedHere | Phase::Done) {
            v.peer = self.peer.clone();
            if self.phase != Phase::Done {
                v.sas = self.conn.as_ref().and_then(|c| c.sas.clone());
            }
        }
        v
    }

    fn end(&mut self, phase: Phase, message: Option<&str>) -> Vec<NOut> {
        self.phase = phase;
        self.message = message.map(str::to_string);
        match self.conn.take() {
            Some(c) => vec![NOut::Close(c.id)],
            None => vec![],
        }
    }

    /// A pair/1 connection arrived from `remote` (authenticated device id). `Err(reason)` = send `refuse` and close.
    pub fn on_connect(&mut self, conn: u64, remote: &str, now: u64) -> std::result::Result<(), &'static str> {
        if now >= self.expires {
            return Err("expired");
        }
        match self.phase {
            Phase::Waiting if self.conn.is_none() => {}
            Phase::LockedOut => return Err("locked-out"),
            Phase::Waiting | Phase::Busy | Phase::Sas | Phase::ConfirmedHere => return Err("busy"),
            _ => return Err("no-session"),
        }
        if remote == self.me.device_id {
            return Err("bad-proof");
        }
        self.conn = Some(NConn {
            id: conn,
            remote: remote.to_string(),
            since: now,
            stage: if self.mode == Mode::Code { NStage::AwaitPake } else { NStage::AwaitHello },
            k: None,
            nonce_a: vec![],
            a: None,
            group_id: String::new(),
            group_name: String::new(),
            member_count: 0,
            sas: None,
            local: None,
            remote_ok: None,
        });
        Ok(())
    }

    /// Drop the current pre-binding attempt and go back to waiting (code mode: counts as a failed attempt).
    fn attempt_failed(&mut self, now: u64, limiter: &mut Limiter, count: bool) -> Vec<NOut> {
        let Some(c) = self.conn.take() else { return vec![] };
        let mut out = vec![];
        if count {
            if limiter.record_failure(now) {
                out.push(NOut::Send(c.id, refuse("locked-out")));
                out.push(NOut::Close(c.id));
                self.phase = Phase::LockedOut;
                self.message = Some("Too many wrong codes. Try again in 10 minutes.".into());
                return out;
            }
            self.attempts_left = self.attempts_left.saturating_sub(1);
            if self.attempts_left == 0 {
                self.code = Some(new_code());
                self.attempts_left = CODE_ATTEMPTS;
                self.message = Some("Wrong code 3 times. Here is a new code.".into());
            } else {
                self.message = Some("Wrong code.".into());
            }
        }
        out.push(NOut::Send(c.id, refuse("bad-proof")));
        out.push(NOut::Close(c.id));
        self.phase = Phase::Waiting;
        out
    }

    /// The connection ended (peer closed or I/O error).
    pub fn on_closed(&mut self, conn: u64) {
        if self.conn.as_ref().map(|c| c.id) != Some(conn) {
            return;
        }
        let stage = self.conn.as_ref().unwrap().stage;
        match stage {
            NStage::AwaitPake | NStage::AwaitConfirm | NStage::AwaitHello => {
                self.conn = None;
                if self.phase == Phase::Busy {
                    self.phase = Phase::Waiting;
                }
            }
            NStage::Sas => {
                self.conn = None;
                self.phase = Phase::Failed;
                self.message = Some("The other device disconnected.".into());
            }
            NStage::Finished => self.conn = None,
        }
    }

    /// Expiry and handshake timeouts.
    pub fn tick(&mut self, now: u64) -> Vec<NOut> {
        if self.is_open() && now >= self.expires {
            return self.end(Phase::Expired, Some("This pairing screen expired."));
        }
        if let Some(c) = &self.conn {
            let limit = if self.mode == Mode::Qr && c.stage == NStage::AwaitHello { QR_HELLO_MS } else { HANDSHAKE_MS };
            if matches!(c.stage, NStage::AwaitPake | NStage::AwaitConfirm | NStage::AwaitHello) && now.saturating_sub(c.since) >= limit {
                let id = c.id;
                self.conn = None;
                if self.phase == Phase::Busy {
                    self.phase = Phase::Waiting;
                }
                return vec![NOut::Send(id, refuse("expired")), NOut::Close(id)];
            }
        }
        vec![]
    }

    /// The owner pressed accept (true) or cancel (false) on N.
    pub fn decide(&mut self, accept: bool) -> Vec<NOut> {
        let Some(c) = self.conn.as_mut() else {
            if accept {
                return vec![];
            }
            return self.end(Phase::Cancelled, None);
        };
        if c.stage != NStage::Sas || c.local.is_some() {
            if accept {
                return vec![];
            }
            return self.cancel();
        }
        let k = c.k.as_ref().unwrap();
        let sas = c.sas.clone().unwrap();
        let mac = b64u_encode(&decision_mac(k, "N", accept, &sas));
        let id = c.id;
        c.local = Some(accept);
        let mut out = vec![NOut::Send(id, Frame::Decision { accept, mac })];
        if accept {
            self.phase = Phase::ConfirmedHere;
        } else {
            out.extend(self.end(Phase::Cancelled, None));
        }
        out
    }

    /// Cancel from N (B button or screen closed). Ends the session for both sides.
    pub fn cancel(&mut self) -> Vec<NOut> {
        if !self.is_open() {
            return vec![];
        }
        let mut out = vec![];
        if let Some(c) = &self.conn {
            match (&c.k, &c.sas) {
                (Some(k), Some(sas)) if c.local.is_none() => {
                    out.push(NOut::Send(c.id, Frame::Decision { accept: false, mac: b64u_encode(&decision_mac(k, "N", false, sas)) }))
                }
                _ => out.push(NOut::Send(c.id, Frame::Done { ok: false, reason: Some("cancelled".into()) })),
            }
        }
        out.extend(self.end(Phase::Cancelled, None));
        out
    }

    /// A frame from connection `conn`. `now` monotonic ms, `wall_ms` for the clock-skew check of admitted ops.
    pub fn on_frame(&mut self, conn: u64, frame: Frame, now: u64, wall_ms: u64, limiter: &mut Limiter) -> Vec<NOut> {
        if self.conn.as_ref().map(|c| c.id) != Some(conn) {
            return vec![NOut::Close(conn)];
        }
        if now >= self.expires {
            return self.end(Phase::Expired, Some("This pairing screen expired."));
        }
        let n_id = self.me.device_id.clone();
        let stage = self.conn.as_ref().unwrap().stage;
        match (stage, frame) {
            (NStage::AwaitPake, Frame::Pake { msg }) => {
                let c = self.conn.as_mut().unwrap();
                let Ok(msg_a) = b64u_decode(&msg) else { return self.attempt_failed(now, limiter, false) };
                let code = self.code.as_ref().expect("code mode");
                let (sp, msg_b) = Spake2::<Ed25519Group>::start_b(
                    &Password::new(code.as_bytes()),
                    &SpakeId::new(c.remote.as_bytes()),
                    &SpakeId::new(n_id.as_bytes()),
                );
                let Ok(key) = sp.finish(&msg_a) else { return self.attempt_failed(now, limiter, false) };
                // Bind the transcript into the confirmation key.
                let th = pake_transcript(&msg_a, &msg_b, &c.remote, &n_id, &self.session_id);
                let mut kc = Zeroizing::new(vec![0u8; 32]);
                hkdf(&key, &[b"emumenu-pake-k", &th], &mut kc);
                c.k = Some(kc);
                c.nonce_a = th.to_vec(); // transcript hash kept until confirmation
                c.stage = NStage::AwaitConfirm;
                self.phase = Phase::Busy;
                vec![NOut::Send(conn, Frame::Pake { msg: b64u_encode(&msg_b) })]
            }
            (NStage::AwaitConfirm, Frame::PakeConfirm { mac }) => {
                let c = self.conn.as_mut().unwrap();
                let th = std::mem::take(&mut c.nonce_a);
                let expect = confirm_mac(c.k.as_ref().unwrap(), "A", &c.remote, &n_id, &th);
                let ok = b64u_decode(&mac).map(|m| ct_eq(&m, &expect)).unwrap_or(false);
                if !ok {
                    return self.attempt_failed(now, limiter, true);
                }
                let mine = confirm_mac(c.k.as_ref().unwrap(), "B", &c.remote, &n_id, &th);
                c.stage = NStage::AwaitHello;
                vec![NOut::Send(conn, Frame::PakeConfirm { mac: b64u_encode(&mine) })]
            }
            (NStage::AwaitHello, Frame::Hello { v, a, group_id, group_name, member_count, nonce_a, proof }) => {
                let remote = self.conn.as_ref().unwrap().remote.clone();
                let nonce_a = b64u_decode(&nonce_a).ok().filter(|n| n.len() == 16);
                let valid = v == 1
                    && a.validate().is_ok()
                    && a.device_id == remote
                    && b32::decode_fixed::<16>(&group_id).is_ok()
                    && identity::valid_name(&group_name)
                    && (1..=crate::group::MAX_MEMBERS as u32).contains(&member_count)
                    && nonce_a.is_some();
                if !valid {
                    return self.attempt_failed(now, limiter, false);
                }
                let nonce_a = nonce_a.unwrap();
                if self.mode == Mode::Qr {
                    let expect = hello_proof(self.s.as_ref(), &remote, &n_id, &nonce_a);
                    let ok = proof.as_deref().and_then(|p| b64u_decode(p).ok()).is_some_and(|p| ct_eq(&p, &expect));
                    if !ok {
                        return self.attempt_failed(now, limiter, false);
                    }
                }
                let s_copy = self.s.clone();
                let c = self.conn.as_mut().unwrap();
                if self.mode == Mode::Qr {
                    c.k = Some(Zeroizing::new(s_copy.to_vec()));
                }
                let nonce_n = random_array::<16>();
                let sas_s = sas(c.k.as_ref().unwrap(), &remote, &n_id, &nonce_a, &nonce_n);
                c.nonce_a = nonce_a;
                c.sas = Some(sas_s);
                c.group_id = group_id;
                c.group_name = group_name.clone();
                c.member_count = member_count;
                self.peer = Some(PeerView {
                    device_id: a.device_id.clone(),
                    name: a.name.clone(),
                    platform: a.platform.clone(),
                    kind: a.kind.clone(),
                    group_name: Some(group_name),
                    member_count: Some(member_count),
                });
                c.a = Some(a);
                c.stage = NStage::Sas;
                self.phase = Phase::Sas;
                self.message = None;
                vec![NOut::Send(conn, Frame::Challenge { nonce_n: b64u_encode(&nonce_n), n: self.me.clone() })]
            }
            (NStage::Sas, Frame::Decision { accept, mac }) => {
                let c = self.conn.as_mut().unwrap();
                let expect = decision_mac(c.k.as_ref().unwrap(), "A", accept, c.sas.as_ref().unwrap());
                let ok = b64u_decode(&mac).map(|m| ct_eq(&m, &expect)).unwrap_or(false);
                if !ok {
                    return self.end(Phase::Failed, Some("Pairing failed (bad confirmation)."));
                }
                if c.remote_ok.is_some() {
                    return self.end(Phase::Failed, Some("Pairing failed (protocol)."));
                }
                c.remote_ok = Some(accept);
                if !accept {
                    return self.end(Phase::Cancelled, Some("Cancelled on the other device."));
                }
                vec![]
            }
            (NStage::Sas, Frame::Admit { ops }) => {
                let c = self.conn.as_ref().unwrap();
                if c.local != Some(true) || c.remote_ok != Some(true) {
                    let mut out = vec![NOut::Send(conn, Frame::Done { ok: false, reason: Some("not-confirmed".into()) })];
                    out.extend(self.end(Phase::Failed, Some("Pairing failed (protocol).")));
                    return out;
                }
                let a_id = c.remote.clone();
                let checked = Group::from_ops(&c.group_id, &ops, Some(wall_ms)).and_then(|g| {
                    if g.is_member(&n_id) && g.is_member(&a_id) {
                        Ok(g)
                    } else {
                        Err(Error::Pair("log does not admit this device".into()))
                    }
                });
                match checked {
                    Ok(g) => {
                        let mut out = vec![NOut::Send(conn, Frame::Done { ok: true, reason: None })];
                        self.conn.as_mut().unwrap().stage = NStage::Finished;
                        self.phase = Phase::Done;
                        self.message = None;
                        out.push(NOut::Joined(Box::new(g)));
                        out
                    }
                    Err(_) => {
                        let mut out = vec![NOut::Send(conn, Frame::Done { ok: false, reason: Some("bad-admit".into()) })];
                        out.extend(self.end(Phase::Failed, Some("Pairing failed (the group log did not verify).")));
                        out
                    }
                }
            }
            (_, Frame::Done { .. }) | (_, Frame::Refuse { .. }) => {
                if matches!(stage, NStage::AwaitPake | NStage::AwaitConfirm | NStage::AwaitHello) {
                    self.conn = None;
                    self.phase = Phase::Waiting;
                    return vec![NOut::Close(conn)];
                }
                self.end(Phase::Cancelled, Some("Cancelled on the other device."))
            }
            (NStage::AwaitPake | NStage::AwaitConfirm | NStage::AwaitHello, _) => self.attempt_failed(now, limiter, false),
            _ => self.end(Phase::Failed, Some("Pairing failed (protocol).")),
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Member (A)

pub enum AOut {
    Send(Frame),
    Close,
    /// Both sides accepted: sign an `add` op for this record and call `admit(ops)`.
    NeedAdmit(DeviceRecord),
    /// N stored the log: the add is complete.
    Added(DeviceRecord),
}

impl fmt::Debug for AOut {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AOut::Send(fr) => write!(f, "Send({fr:?})"),
            AOut::Close => write!(f, "Close"),
            AOut::NeedAdmit(d) => write!(f, "NeedAdmit({})", d.device_id),
            AOut::Added(d) => write!(f, "Added({})", d.device_id),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AStage {
    Start,
    AwaitPake,
    AwaitConfirm,
    AwaitChallenge,
    Sas,
    AwaitDone,
    Finished,
}

/// Group facts A sends in `hello`.
#[derive(Clone, Debug)]
pub struct GroupInfo {
    pub group_id: String,
    pub group_name: String,
    pub member_count: u32,
}

pub struct MemberSession {
    mode: Mode,
    me: DeviceRecord,
    group: GroupInfo,
    n_id: String,
    n_name: String,
    session_id: String,
    secret: Zeroizing<Vec<u8>>, // s (QR) or the code (code mode, until PAKE)
    spake: Option<Spake2<Ed25519Group>>,
    msg_a: Vec<u8>,
    th: Vec<u8>,
    k: Option<Zeroizing<Vec<u8>>>,
    nonce_a: [u8; 16],
    n: Option<DeviceRecord>,
    sas: Option<String>,
    local: Option<bool>,
    remote_ok: Option<bool>,
    stage: AStage,
    phase: Phase,
    message: Option<String>,
    expires: u64,
}

impl fmt::Debug for MemberSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MemberSession")
            .field("mode", &self.mode)
            .field("peer", &self.n_id)
            .field("phase", &self.phase)
            .field("secrets", &"[redacted]")
            .finish()
    }
}

impl MemberSession {
    /// QR flow: `qr` was scanned (parse it with `PairQr::parse` first).
    pub fn from_qr(qr: &PairQr, me: DeviceRecord, group: GroupInfo, now: u64) -> Result<MemberSession> {
        if qr.device_id == me.device_id {
            return Err(Error::Pair("this is this device's own QR".into()));
        }
        Ok(Self::new(Mode::Qr, me, group, qr.device_id.clone(), qr.name.clone(), String::new(), qr.secret.to_vec(), now))
    }

    /// Code flow: session `session_id` of device `n_id` (from the LAN list), code typed by the owner.
    pub fn from_code(n_id: &str, n_name: &str, session_id: &str, code: &str, me: DeviceRecord, group: GroupInfo, now: u64) -> Result<MemberSession> {
        if code.len() != 8 || !code.bytes().all(|c| c.is_ascii_digit()) {
            return Err(Error::Invalid("the code has 8 digits".into()));
        }
        if !identity::is_device_id(n_id) || n_id == me.device_id {
            return Err(Error::Invalid("bad device".into()));
        }
        Ok(Self::new(Mode::Code, me, group, n_id.into(), n_name.into(), session_id.into(), code.as_bytes().to_vec(), now))
    }

    #[allow(clippy::too_many_arguments)]
    fn new(mode: Mode, me: DeviceRecord, group: GroupInfo, n_id: String, n_name: String, session_id: String, secret: Vec<u8>, now: u64) -> MemberSession {
        MemberSession {
            mode,
            me,
            group,
            n_id,
            n_name,
            session_id,
            secret: Zeroizing::new(secret),
            spake: None,
            msg_a: vec![],
            th: vec![],
            k: None,
            nonce_a: random_array::<16>(),
            n: None,
            sas: None,
            local: None,
            remote_ok: None,
            stage: AStage::Start,
            phase: Phase::Busy,
            message: None,
            expires: now + SESSION_MS,
        }
    }

    pub fn peer_id(&self) -> &str {
        &self.n_id
    }
    pub fn phase(&self) -> Phase {
        self.phase
    }
    pub fn is_open(&self) -> bool {
        !self.phase.is_terminal()
    }

    pub fn view(&self) -> PairView {
        let mut v = PairView::idle("member");
        v.mode = Some(self.mode);
        v.phase = self.phase;
        v.message = self.message.clone();
        if !self.session_id.is_empty() {
            v.session_id = Some(self.session_id.clone());
        }
        v.peer = Some(match &self.n {
            Some(n) => PeerView { device_id: n.device_id.clone(), name: n.name.clone(), platform: n.platform.clone(), kind: n.kind.clone(), ..Default::default() },
            None => PeerView { device_id: self.n_id.clone(), name: self.n_name.clone(), ..Default::default() },
        });
        if matches!(self.phase, Phase::Sas | Phase::ConfirmedHere) {
            v.sas = self.sas.clone();
        }
        v
    }

    fn hello(&self, proof: Option<String>) -> Frame {
        Frame::Hello {
            v: 1,
            a: self.me.clone(),
            group_id: self.group.group_id.clone(),
            group_name: self.group.group_name.clone(),
            member_count: self.group.member_count,
            nonce_a: b64u_encode(&self.nonce_a),
            proof,
        }
    }

    fn end(&mut self, phase: Phase, message: Option<&str>) -> Vec<AOut> {
        self.phase = phase;
        self.message = message.map(str::to_string);
        self.stage = AStage::Finished;
        self.spake = None;
        vec![AOut::Close]
    }

    /// First frames after the connection to N is open.
    pub fn start(&mut self) -> Vec<AOut> {
        if self.stage != AStage::Start {
            return vec![];
        }
        match self.mode {
            Mode::Qr => {
                let proof = hello_proof(&self.secret, &self.me.device_id, &self.n_id, &self.nonce_a);
                self.stage = AStage::AwaitChallenge;
                vec![AOut::Send(self.hello(Some(b64u_encode(&proof))))]
            }
            Mode::Code => {
                let (sp, msg_a) = Spake2::<Ed25519Group>::start_a(
                    &Password::new(&*self.secret),
                    &SpakeId::new(self.me.device_id.as_bytes()),
                    &SpakeId::new(self.n_id.as_bytes()),
                );
                self.secret = Zeroizing::new(vec![]);
                self.spake = Some(sp);
                self.msg_a = msg_a.clone();
                self.stage = AStage::AwaitPake;
                vec![AOut::Send(Frame::Pake { msg: b64u_encode(&msg_a) })]
            }
        }
    }

    pub fn tick(&mut self, now: u64) -> Vec<AOut> {
        if self.is_open() && now >= self.expires {
            return self.end(Phase::Expired, Some("Pairing timed out."));
        }
        vec![]
    }

    pub fn on_closed(&mut self) {
        if self.is_open() {
            self.phase = Phase::Failed;
            self.message = Some("The other device disconnected.".into());
            self.stage = AStage::Finished;
        }
    }

    pub fn on_frame(&mut self, frame: Frame) -> Vec<AOut> {
        let a_id = self.me.device_id.clone();
        match (self.stage, frame) {
            (AStage::AwaitPake, Frame::Pake { msg }) => {
                let sp = self.spake.take().expect("spake started");
                let Ok(msg_b) = b64u_decode(&msg) else { return self.end(Phase::Failed, Some("Pairing failed (protocol).")) };
                let Ok(key) = sp.finish(&msg_b) else { return self.end(Phase::Failed, Some("Pairing failed (protocol).")) };
                let th = pake_transcript(&self.msg_a, &msg_b, &a_id, &self.n_id, &self.session_id);
                let mut kc = Zeroizing::new(vec![0u8; 32]);
                hkdf(&key, &[b"emumenu-pake-k", &th], &mut kc);
                let mac = confirm_mac(&kc, "A", &a_id, &self.n_id, &th);
                self.k = Some(kc);
                self.th = th.to_vec();
                self.stage = AStage::AwaitConfirm;
                vec![AOut::Send(Frame::PakeConfirm { mac: b64u_encode(&mac) })]
            }
            (AStage::AwaitConfirm, Frame::PakeConfirm { mac }) => {
                let expect = confirm_mac(self.k.as_ref().unwrap(), "B", &a_id, &self.n_id, &self.th);
                if !b64u_decode(&mac).map(|m| ct_eq(&m, &expect)).unwrap_or(false) {
                    return self.end(Phase::Failed, Some("Pairing failed (bad confirmation)."));
                }
                self.stage = AStage::AwaitChallenge;
                vec![AOut::Send(self.hello(None))]
            }
            (AStage::AwaitChallenge, Frame::Challenge { nonce_n, n }) => {
                let nonce_n = b64u_decode(&nonce_n).ok().filter(|x| x.len() == 16);
                if n.validate().is_err() || n.device_id != self.n_id || nonce_n.is_none() {
                    return self.end(Phase::Failed, Some("Pairing failed (protocol)."));
                }
                if self.mode == Mode::Qr {
                    self.k = Some(Zeroizing::new(self.secret.to_vec()));
                    self.secret = Zeroizing::new(vec![]);
                }
                self.sas = Some(sas(self.k.as_ref().unwrap(), &a_id, &self.n_id, &self.nonce_a, &nonce_n.unwrap()));
                self.n = Some(n);
                self.stage = AStage::Sas;
                self.phase = Phase::Sas;
                vec![]
            }
            (AStage::Sas, Frame::Decision { accept, mac }) => {
                let expect = decision_mac(self.k.as_ref().unwrap(), "N", accept, self.sas.as_ref().unwrap());
                if !b64u_decode(&mac).map(|m| ct_eq(&m, &expect)).unwrap_or(false) || self.remote_ok.is_some() {
                    return self.end(Phase::Failed, Some("Pairing failed (bad confirmation)."));
                }
                self.remote_ok = Some(accept);
                if !accept {
                    return self.end(Phase::Cancelled, Some("Cancelled on the other device."));
                }
                self.maybe_admit()
            }
            (AStage::AwaitDone, Frame::Done { ok: true, .. }) => {
                let n = self.n.clone().unwrap();
                self.stage = AStage::Finished;
                self.phase = Phase::Done;
                vec![AOut::Added(n), AOut::Close]
            }
            (AStage::AwaitPake | AStage::AwaitConfirm, Frame::Refuse { reason }) if reason == "bad-proof" => {
                self.end(Phase::Failed, Some("Wrong code."))
            }
            (_, Frame::Refuse { reason }) => {
                let msg = match reason.as_str() {
                    "busy" => "That device is already pairing with another device.",
                    "expired" => "That pairing screen expired.",
                    "locked-out" => "That device stopped pairing for 10 minutes after too many wrong codes.",
                    "no-session" => "That device is not showing a pairing screen.",
                    _ => "Pairing failed.",
                };
                self.end(Phase::Failed, Some(msg))
            }
            (_, Frame::Done { ok: false, reason }) => {
                if reason.as_deref() == Some("cancelled") {
                    self.end(Phase::Cancelled, Some("Cancelled on the other device."))
                } else {
                    self.end(Phase::Failed, Some("Pairing failed."))
                }
            }
            _ => self.end(Phase::Failed, Some("Pairing failed (protocol).")),
        }
    }

    fn maybe_admit(&mut self) -> Vec<AOut> {
        if self.local == Some(true) && self.remote_ok == Some(true) && self.stage == AStage::Sas {
            return vec![AOut::NeedAdmit(self.n.clone().unwrap())];
        }
        vec![]
    }

    /// The owner pressed accept (true) or cancel (false) on A.
    pub fn decide(&mut self, accept: bool) -> Vec<AOut> {
        if self.stage != AStage::Sas || self.local.is_some() {
            return if accept { vec![] } else { self.cancel() };
        }
        let mac = b64u_encode(&decision_mac(self.k.as_ref().unwrap(), "A", accept, self.sas.as_ref().unwrap()));
        self.local = Some(accept);
        let mut out = vec![AOut::Send(Frame::Decision { accept, mac })];
        if !accept {
            out.extend(self.end(Phase::Cancelled, None));
            return out;
        }
        self.phase = Phase::ConfirmedHere;
        out.extend(self.maybe_admit());
        out
    }

    /// After `NeedAdmit`: the full log including the new `add` op.
    pub fn admit(&mut self, ops: Vec<GroupOp>) -> Vec<AOut> {
        if self.stage != AStage::Sas || self.local != Some(true) || self.remote_ok != Some(true) {
            return vec![];
        }
        self.stage = AStage::AwaitDone;
        vec![AOut::Send(Frame::Admit { ops })]
    }

    pub fn cancel(&mut self) -> Vec<AOut> {
        if !self.is_open() {
            return vec![];
        }
        let mut out = vec![];
        match (&self.k, &self.sas) {
            (Some(k), Some(sas)) if self.local.is_none() => {
                out.push(AOut::Send(Frame::Decision { accept: false, mac: b64u_encode(&decision_mac(k, "A", false, sas)) }))
            }
            _ => out.push(AOut::Send(Frame::Done { ok: false, reason: Some("cancelled".into()) })),
        }
        out.extend(self.end(Phase::Cancelled, None));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hlc::Clock;
    use crate::identity::Identity;

    const W: u64 = 1_765_000_000_000; // wall ms
    const M: u64 = 50_000; // monotonic ms

    struct Dev {
        id: Identity,
        clock: Clock,
        g: Option<Group>,
        name: &'static str,
    }
    impl Dev {
        fn new(name: &'static str) -> Dev {
            let id = Identity::generate();
            let clock = Clock::new(&id.device_id());
            Dev { id, clock, g: None, name }
        }
        fn rec(&self) -> DeviceRecord {
            DeviceRecord { device_id: self.id.device_id(), box_pub: self.id.box_pub(), name: self.name.into(), platform: "linux".into(), kind: "desktop".into(), created_at: W }
        }
        fn info(&self) -> GroupInfo {
            let g = self.g.as_ref().unwrap();
            GroupInfo { group_id: g.group_id().into(), group_name: g.group_name().into(), member_count: g.members().len() as u32 }
        }
    }

    fn member() -> Dev {
        let mut a = Dev::new("Aidan's phone");
        let r = a.rec();
        a.g = Some(Group::create(&a.id, r, "My devices", &mut a.clock, W).unwrap());
        a
    }

    /// Pump frames between A and N until quiet. Returns what each side saw besides frames.
    fn pump(a: &mut Dev, ms: &mut MemberSession, ns: &mut NewSession, lim: &mut Limiter, conn: u64, a_out: Vec<AOut>, n_out: Vec<NOut>) -> (bool, Option<Group>, bool) {
        let mut to_n: VecDeque<Frame> = VecDeque::new();
        let mut to_a: VecDeque<Frame> = VecDeque::new();
        let (mut a_closed, mut joined, mut added) = (false, None, false);
        let handle_a = |outs: Vec<AOut>, to_n: &mut VecDeque<Frame>, a: &mut Dev, ms: &mut MemberSession, a_closed: &mut bool, added: &mut bool| {
            let mut q: VecDeque<AOut> = outs.into();
            while let Some(o) = q.pop_front() {
                match o {
                    AOut::Send(f) => to_n.push_back(f),
                    AOut::Close => *a_closed = true,
                    AOut::NeedAdmit(rec) => {
                        let (id, cl) = (&a.id, &mut a.clock);
                        a.g.as_mut().unwrap().add(id, cl, W + 10, rec).unwrap();
                        let ops = a.g.as_ref().unwrap().ops().to_vec();
                        q.extend(ms.admit(ops));
                    }
                    AOut::Added(_) => *added = true,
                }
            }
        };
        let handle_n = |outs: Vec<NOut>, to_a: &mut VecDeque<Frame>, joined: &mut Option<Group>| {
            for o in outs {
                match o {
                    NOut::Send(_, f) => to_a.push_back(f),
                    NOut::Close(_) => {}
                    NOut::Joined(g) => *joined = Some(*g),
                }
            }
        };
        handle_a(a_out, &mut to_n, a, ms, &mut a_closed, &mut added);
        handle_n(n_out, &mut to_a, &mut joined);
        for _ in 0..50 {
            if to_n.is_empty() && to_a.is_empty() {
                break;
            }
            while let Some(f) = to_n.pop_front() {
                // Frames go through JSON like on the wire.
                let f: Frame = serde_json::from_slice(&serde_json::to_vec(&f).unwrap()).unwrap();
                let outs = ns.on_frame(conn, f, M + 100, W + 100, lim);
                handle_n(outs, &mut to_a, &mut joined);
            }
            while let Some(f) = to_a.pop_front() {
                let f: Frame = serde_json::from_slice(&serde_json::to_vec(&f).unwrap()).unwrap();
                let outs = ms.on_frame(f);
                handle_a(outs, &mut to_n, a, ms, &mut a_closed, &mut added);
            }
        }
        (a_closed, joined, added)
    }

    #[test]
    fn qr_roundtrip_and_strictness() {
        let n = Dev::new("Living room PC");
        let lim = Limiter::default();
        let ns = NewSession::start(Mode::Qr, n.rec(), vec!["192.168.1.20:4433".into()], M, W, &lim).unwrap();
        let text = ns.qr_text().unwrap();
        assert!(text.starts_with("emumenu:pair?v=1&g=0&id="));
        let qr = PairQr::parse(&text, W / 1000).unwrap();
        assert_eq!(qr.device_id, n.id.device_id());
        assert_eq!(qr.name, "Living room PC");
        assert_eq!(qr.addrs, vec!["192.168.1.20:4433".to_string()]);
        assert_eq!(qr.encode(), text);
        // Expired, unknown version, bad lengths, extra fields.
        assert!(PairQr::parse(&text, qr.exp + 1).is_err());
        assert!(PairQr::parse(&text.replace("v=1", "v=2"), W / 1000).is_err());
        let s = b64u_encode(qr.secret.as_ref());
        assert!(PairQr::parse(&text.replace(&s, &s[..s.len() - 2]), W / 1000).is_err());
        assert!(PairQr::parse(&text.replace(&qr.device_id, &qr.device_id[..50]), W / 1000).is_err());
        assert!(PairQr::parse(&format!("{text}&x=1"), W / 1000).is_err());
        assert!(PairQr::parse("https://example.com", W / 1000).is_err());
        assert!(!format!("{qr:?}").contains(&s));
    }

    #[test]
    fn qr_flow_pairs_and_both_sas_match() {
        let mut a = member();
        let n = Dev::new("Living room PC");
        let mut lim = Limiter::default();
        let mut ns = NewSession::start(Mode::Qr, n.rec(), vec![], M, W, &lim).unwrap();
        let qr = PairQr::parse(&ns.qr_text().unwrap(), W / 1000).unwrap();
        let mut ms = MemberSession::from_qr(&qr, a.rec(), a.info(), M).unwrap();
        ns.on_connect(1, &a.id.device_id(), M).unwrap();
        let start = ms.start();
        pump(&mut a, &mut ms, &mut ns, &mut lim, 1, start, vec![]);
        assert_eq!(ns.phase(), Phase::Sas);
        assert_eq!(ms.phase(), Phase::Sas);
        let (sa, sn) = (ms.view().sas.unwrap(), ns.view().sas.unwrap());
        assert_eq!(sa, sn);
        assert_eq!(sa.len(), 7);
        assert_eq!(ns.view().peer.unwrap().name, "Aidan's phone");
        assert_eq!(ns.view().peer.unwrap().member_count, Some(1));
        // N accepts first, then A.
        let n_out = ns.decide(true);
        assert_eq!(ns.phase(), Phase::ConfirmedHere);
        pump(&mut a, &mut ms, &mut ns, &mut lim, 1, vec![], n_out);
        let a_out = ms.decide(true);
        let (_, joined, added) = pump(&mut a, &mut ms, &mut ns, &mut lim, 1, a_out, vec![]);
        let g = joined.expect("N joined");
        assert!(added);
        assert_eq!(ns.phase(), Phase::Done);
        assert_eq!(ms.phase(), Phase::Done);
        assert_eq!(g.members().len(), 2);
        assert!(a.g.as_ref().unwrap().is_member(&n.id.device_id()));
    }

    #[test]
    fn code_flow_pairs() {
        let mut a = member();
        let n = Dev::new("Laptop");
        let mut lim = Limiter::default();
        let mut ns = NewSession::start(Mode::Code, n.rec(), vec![], M, W, &lim).unwrap();
        let v = ns.view();
        let code = v.code.clone().unwrap();
        assert_eq!(code.len(), 8);
        assert_eq!(v.attempts_left, Some(3));
        let mut ms = MemberSession::from_code(&n.id.device_id(), "Laptop", ns.session_id(), &code, a.rec(), a.info(), M).unwrap();
        ns.on_connect(7, &a.id.device_id(), M).unwrap();
        let start = ms.start();
        pump(&mut a, &mut ms, &mut ns, &mut lim, 7, start, vec![]);
        assert_eq!(ms.view().sas, ns.view().sas);
        assert!(ns.view().code.is_none(), "code hidden once paired");
        let a_out = ms.decide(true);
        pump(&mut a, &mut ms, &mut ns, &mut lim, 7, a_out, vec![]);
        let n_out = ns.decide(true);
        let (_, joined, added) = pump(&mut a, &mut ms, &mut ns, &mut lim, 7, vec![], n_out);
        assert!(joined.is_some() && added);
    }

    #[test]
    fn wrong_code_three_times_gives_new_code_then_lockout() {
        let mut a = member();
        let n = Dev::new("Laptop");
        let mut lim = Limiter::default();
        let mut ns = NewSession::start(Mode::Code, n.rec(), vec![], M, W, &lim).unwrap();
        let first = ns.view().code.unwrap();
        let wrong = if first == "00000000" { "11111111" } else { "00000000" };
        let mut conn = 0;
        let mut try_code = |a: &mut Dev, ns: &mut NewSession, lim: &mut Limiter, code: &str| {
            conn += 1;
            let mut ms = MemberSession::from_code(&n.id.device_id(), "Laptop", ns.session_id(), code, a.rec(), a.info(), M).unwrap();
            if ns.on_connect(conn, &a.id.device_id(), M).is_err() {
                return Phase::Failed;
            }
            let start = ms.start();
            pump(a, &mut ms, ns, lim, conn, start, vec![]);
            ms.phase()
        };
        assert_eq!(try_code(&mut a, &mut ns, &mut lim, wrong), Phase::Failed);
        assert_eq!(ns.view().attempts_left, Some(2));
        assert_eq!(ns.phase(), Phase::Waiting);
        try_code(&mut a, &mut ns, &mut lim, wrong);
        assert_eq!(ns.view().attempts_left, Some(1));
        try_code(&mut a, &mut ns, &mut lim, wrong);
        let second = ns.view().code.unwrap();
        assert_eq!(ns.view().attempts_left, Some(3), "attempts reset with the new code");
        assert_ne!(second, first, "new code after 3 failures");
        // The old code no longer works.
        assert_eq!(try_code(&mut a, &mut ns, &mut lim, &first), Phase::Failed);
        // Keep failing: 10 failures in 10 minutes lock pairing.
        for _ in 0..5 {
            try_code(&mut a, &mut ns, &mut lim, "12345678");
        }
        let code_now = ns.view().code;
        let _ = try_code(&mut a, &mut ns, &mut lim, if code_now.as_deref() == Some("87654321") { "12345678" } else { "87654321" });
        assert_eq!(ns.phase(), Phase::LockedOut);
        assert!(lim.locked(M + 100));
        assert!(NewSession::start(Mode::Code, n.rec(), vec![], M + 1000, W, &lim).is_err());
        assert!(!lim.locked(M + 100 + LOCKOUT_MS));
        assert!(NewSession::start(Mode::Code, n.rec(), vec![], M + 100 + LOCKOUT_MS, W, &lim).is_ok());
    }

    #[test]
    fn failures_outside_window_do_not_lock() {
        let mut lim = Limiter::default();
        for i in 0..20u64 {
            assert!(!lim.record_failure(i * 70_000)); // one every 70 s: never 10 within 10 minutes
        }
        let mut lim = Limiter::default();
        for i in 0..9 {
            assert!(!lim.record_failure(i));
        }
        assert!(lim.record_failure(9));
    }

    #[test]
    fn wrong_proof_refused() {
        let mut a = member();
        let n = Dev::new("PC");
        let mut lim = Limiter::default();
        let mut ns = NewSession::start(Mode::Qr, n.rec(), vec![], M, W, &lim).unwrap();
        let mut qr = PairQr::parse(&ns.qr_text().unwrap(), W / 1000).unwrap();
        qr.secret = Zeroizing::new([0u8; 16]); // photographed a different QR / guessed
        let mut ms = MemberSession::from_qr(&qr, a.rec(), a.info(), M).unwrap();
        ns.on_connect(1, &a.id.device_id(), M).unwrap();
        let start = ms.start();
        pump(&mut a, &mut ms, &mut ns, &mut lim, 1, start, vec![]);
        assert_eq!(ms.phase(), Phase::Failed);
        assert_eq!(ns.phase(), Phase::Waiting, "N keeps waiting for the real member");
        // Hello from a device other than the authenticated connection peer is refused too.
        let other = member();
        let qr = PairQr::parse(&ns.qr_text().unwrap(), W / 1000).unwrap();
        let mut ms = MemberSession::from_qr(&qr, other.rec(), other.info(), M).unwrap();
        ns.on_connect(2, &a.id.device_id(), M).unwrap(); // transport says A, hello says `other`
        let start = ms.start();
        let mut other = other;
        pump(&mut other, &mut ms, &mut ns, &mut lim, 2, start, vec![]);
        assert_eq!(ms.phase(), Phase::Failed);
        assert_eq!(ns.phase(), Phase::Waiting);
    }

    #[test]
    fn second_hello_while_busy_is_refused() {
        let mut a = member();
        let n = Dev::new("PC");
        let mut lim = Limiter::default();
        let mut ns = NewSession::start(Mode::Qr, n.rec(), vec![], M, W, &lim).unwrap();
        let qr = PairQr::parse(&ns.qr_text().unwrap(), W / 1000).unwrap();
        let mut ms = MemberSession::from_qr(&qr, a.rec(), a.info(), M).unwrap();
        ns.on_connect(1, &a.id.device_id(), M).unwrap();
        let start = ms.start();
        pump(&mut a, &mut ms, &mut ns, &mut lim, 1, start, vec![]);
        assert_eq!(ns.phase(), Phase::Sas);
        let b = member();
        assert_eq!(ns.on_connect(2, &b.id.device_id(), M + 1), Err("busy"));
        // Frames on a connection that is not the bound one are dropped.
        let outs = ns.on_frame(2, Frame::Pake { msg: "x".into() }, M + 1, W, &mut lim);
        assert!(matches!(outs.as_slice(), [NOut::Close(2)]));
        assert_eq!(ns.phase(), Phase::Sas);
    }

    #[test]
    fn expiry_with_injected_time() {
        let n = Dev::new("PC");
        let lim = Limiter::default();
        let mut ns = NewSession::start(Mode::Qr, n.rec(), vec![], M, W, &lim).unwrap();
        assert!(ns.tick(M + SESSION_MS - 1).is_empty());
        assert_eq!(ns.phase(), Phase::Waiting);
        ns.tick(M + SESSION_MS);
        assert_eq!(ns.phase(), Phase::Expired);
        let a = member();
        assert_eq!(ns.on_connect(1, &a.id.device_id(), M + SESSION_MS), Err("expired"));
        // Handshake timeout frees the session for the next device.
        let mut ns = NewSession::start(Mode::Code, n.rec(), vec![], M, W, &lim).unwrap();
        ns.on_connect(1, &a.id.device_id(), M).unwrap();
        assert!(!ns.accepting());
        let outs = ns.tick(M + HANDSHAKE_MS);
        assert!(outs.iter().any(|o| matches!(o, NOut::Close(1))));
        assert!(ns.accepting());
        // Member side times out too.
        let mut ms = MemberSession::from_code(&n.id.device_id(), "PC", "abc", "12345678", a.rec(), a.info(), M).unwrap();
        ms.tick(M + SESSION_MS);
        assert_eq!(ms.phase(), Phase::Expired);
    }

    #[test]
    fn cancel_on_either_side_ends_both() {
        for cancel_on_n in [true, false] {
            for at_sas in [true, false] {
                let mut a = member();
                let n = Dev::new("PC");
                let mut lim = Limiter::default();
                let mut ns = NewSession::start(Mode::Qr, n.rec(), vec![], M, W, &lim).unwrap();
                let qr = PairQr::parse(&ns.qr_text().unwrap(), W / 1000).unwrap();
                let mut ms = MemberSession::from_qr(&qr, a.rec(), a.info(), M).unwrap();
                ns.on_connect(1, &a.id.device_id(), M).unwrap();
                let start = ms.start();
                pump(&mut a, &mut ms, &mut ns, &mut lim, 1, start, vec![]);
                if !at_sas {
                    // one side already accepted
                    let o = ms.decide(true);
                    pump(&mut a, &mut ms, &mut ns, &mut lim, 1, o, vec![]);
                }
                if cancel_on_n {
                    let o = ns.cancel();
                    pump(&mut a, &mut ms, &mut ns, &mut lim, 1, vec![], o);
                } else {
                    let o = ms.cancel();
                    pump(&mut a, &mut ms, &mut ns, &mut lim, 1, o, vec![]);
                }
                assert_eq!(ns.phase(), Phase::Cancelled, "n: cancel_on_n={cancel_on_n} at_sas={at_sas}");
                assert_eq!(ms.phase(), Phase::Cancelled, "a: cancel_on_n={cancel_on_n} at_sas={at_sas}");
                assert!(!a.g.as_ref().unwrap().is_member(&n.id.device_id()));
            }
        }
    }

    #[test]
    fn forged_decision_mac_fails() {
        let mut a = member();
        let n = Dev::new("PC");
        let mut lim = Limiter::default();
        let mut ns = NewSession::start(Mode::Qr, n.rec(), vec![], M, W, &lim).unwrap();
        let qr = PairQr::parse(&ns.qr_text().unwrap(), W / 1000).unwrap();
        let mut ms = MemberSession::from_qr(&qr, a.rec(), a.info(), M).unwrap();
        ns.on_connect(1, &a.id.device_id(), M).unwrap();
        let start = ms.start();
        pump(&mut a, &mut ms, &mut ns, &mut lim, 1, start, vec![]);
        ns.on_frame(1, Frame::Decision { accept: true, mac: b64u_encode(&[0u8; 32]) }, M + 1, W, &mut lim);
        assert_eq!(ns.phase(), Phase::Failed);
    }

    #[test]
    fn admit_without_this_device_is_refused() {
        let mut a = member();
        let n = Dev::new("PC");
        let mut lim = Limiter::default();
        let mut ns = NewSession::start(Mode::Qr, n.rec(), vec![], M, W, &lim).unwrap();
        let qr = PairQr::parse(&ns.qr_text().unwrap(), W / 1000).unwrap();
        let mut ms = MemberSession::from_qr(&qr, a.rec(), a.info(), M).unwrap();
        ns.on_connect(1, &a.id.device_id(), M).unwrap();
        let start = ms.start();
        pump(&mut a, &mut ms, &mut ns, &mut lim, 1, start, vec![]);
        let o = ns.decide(true);
        pump(&mut a, &mut ms, &mut ns, &mut lim, 1, vec![], o);
        // A accepts but sends a log without N's add.
        let mut o = ms.decide(true);
        o.retain(|x| matches!(x, AOut::Send(_)));
        pump(&mut a, &mut ms, &mut ns, &mut lim, 1, o, vec![]);
        let ops = a.g.as_ref().unwrap().ops().to_vec();
        let outs = ns.on_frame(1, Frame::Admit { ops }, M + 2, W, &mut lim);
        assert!(outs.iter().all(|o| !matches!(o, NOut::Joined(_))));
        assert_eq!(ns.phase(), Phase::Failed);
    }

    #[test]
    fn sas_and_label_shape() {
        let s = sas(&[1u8; 16], "a", "n", &[2u8; 16], &[3u8; 16]);
        assert_eq!(s.len(), 7);
        assert_eq!(&s[3..4], " ");
        assert_ne!(s, sas(&[1u8; 16], "a", "n", &[2u8; 16], &[4u8; 16]));
        let l = session_label(&[9u8; 16]);
        assert_eq!(l.split(' ').count(), 2);
        assert_eq!(l, session_label(&[9u8; 16]));
    }

    #[test]
    fn debug_output_has_no_secrets() {
        let mut a = member();
        let n = Dev::new("PC");
        let mut lim = Limiter::default();
        let mut ns = NewSession::start(Mode::Code, n.rec(), vec![], M, W, &lim).unwrap();
        let code = ns.view().code.unwrap();
        let mut ms = MemberSession::from_code(&n.id.device_id(), "PC", ns.session_id(), &code, a.rec(), a.info(), M).unwrap();
        ns.on_connect(1, &a.id.device_id(), M).unwrap();
        let start = ms.start();
        pump(&mut a, &mut ms, &mut ns, &mut lim, 1, start, vec![]);
        let sas = ns.view().sas.unwrap();
        let qns = NewSession::start(Mode::Qr, n.rec(), vec![], M, W, &lim).unwrap();
        let qr_text = qns.qr_text().unwrap();
        let qr = PairQr::parse(&qr_text, W / 1000).unwrap();
        let s_b64 = b64u_encode(qr.secret.as_ref());
        let dumps = [
            format!("{ns:?}"),
            format!("{ms:?}"),
            format!("{qns:?}"),
            format!("{qr:?}"),
            format!("{:?}", ns.view()),
            format!("{:?}", ms.view()),
            format!("{:?}", qns.view()),
            format!("{:?}", Frame::Pake { msg: "secretish".into() }),
            format!("{:?}", a.id),
        ];
        for d in dumps {
            assert!(!d.contains(&code), "{d}");
            assert!(!d.contains(&sas), "{d}");
            assert!(!d.contains(&s_b64), "{d}");
            assert!(!d.contains("secretish"), "{d}");
        }
    }
}
