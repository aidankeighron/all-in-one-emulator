//! Device identity: Ed25519 signing key (its public key is the device id and the iroh endpoint id) and an X25519 box
//! key (S7 sealing). Kept in `<configDir>/identity/device.json`, mode 0600 in a 0700 directory, optionally encrypted
//! ("wrapped") with a 32-byte wrap key that Electron keeps in the OS keyring.
//!
//! Rules: a corrupt or unreadable file is an error and is never replaced; a wrapped file without its wrap key (or with
//! a wrong one) is `Locked`; a new identity is made only when no file exists. Secrets never appear in `Debug`, errors or
//! logs.

use crate::{b32, b64u_decode, b64u_encode, random_array, Error, Result};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use zeroize::{Zeroize, Zeroizing};

pub const SECRETS_FILE: &str = "device.json";
pub const PROFILE_FILE: &str = "profile.json";

/// A device's secret keys.
pub struct Identity {
    signing: SigningKey,
    boxk: x25519_dalek::StaticSecret,
    vault: Option<Zeroizing<[u8; 32]>>,
}

impl fmt::Debug for Identity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Identity").field("deviceId", &self.device_id()).field("secrets", &"[redacted]").finish()
    }
}

impl Identity {
    /// Fresh keys from the OS RNG.
    pub fn generate() -> Identity {
        let mut seed = Zeroizing::new(random_array::<32>());
        let mut boxs = Zeroizing::new(random_array::<32>());
        let id = Identity::from_parts(&seed, &boxs, None);
        seed.zeroize();
        boxs.zeroize();
        id
    }

    fn from_parts(seed: &[u8; 32], boxs: &[u8; 32], vault: Option<[u8; 32]>) -> Identity {
        Identity {
            signing: SigningKey::from_bytes(seed),
            boxk: x25519_dalek::StaticSecret::from(*boxs),
            vault: vault.map(Zeroizing::new),
        }
    }

    /// base32 of the Ed25519 public key (52 chars).
    pub fn device_id(&self) -> String {
        b32::encode(self.signing.verifying_key().as_bytes())
    }

    pub fn public_key(&self) -> [u8; 32] {
        self.signing.verifying_key().to_bytes()
    }

    /// base32 of the X25519 public key.
    pub fn box_pub(&self) -> String {
        b32::encode(x25519_dalek::PublicKey::from(&self.boxk).as_bytes())
    }

    /// The Ed25519 seed (for the iroh endpoint secret key). Handle with care; zeroized on drop.
    pub fn signing_seed(&self) -> Zeroizing<[u8; 32]> {
        Zeroizing::new(self.signing.to_bytes())
    }

    /// The X25519 secret (S7 vault). Zeroized on drop.
    pub fn box_secret(&self) -> Zeroizing<[u8; 32]> {
        Zeroizing::new(self.boxk.to_bytes())
    }

    pub fn vault_key(&self) -> Option<&[u8; 32]> {
        self.vault.as_deref()
    }

    pub fn set_vault_key(&mut self, k: [u8; 32]) {
        self.vault = Some(Zeroizing::new(k));
    }

    /// A copy of these keys with `k` as the vault key (S7: created on first use, then saved with `save`).
    pub fn with_vault_key(&self, k: &[u8; 32]) -> Identity {
        let seed = self.signing_seed();
        let boxs = self.box_secret();
        Identity::from_parts(&seed, &boxs, Some(*k))
    }

    /// Ed25519 signature over `msg`.
    pub fn sign(&self, msg: &[u8]) -> [u8; 64] {
        self.signing.sign(msg).to_bytes()
    }
}

/// Verify an Ed25519 signature by `device_id` (strict verification: rejects small-order keys and malleable sigs).
pub fn verify(device_id: &str, msg: &[u8], sig: &[u8]) -> Result<()> {
    let pk = b32::decode_fixed::<32>(device_id).map_err(|_| Error::BadSignature)?;
    let vk = VerifyingKey::from_bytes(&pk).map_err(|_| Error::BadSignature)?;
    let sig: [u8; 64] = sig.try_into().map_err(|_| Error::BadSignature)?;
    vk.verify_strict(msg, &Signature::from_bytes(&sig)).map_err(|_| Error::BadSignature)
}

/// `true` when `s` is a well-formed device id (52-char base32 of a valid Ed25519 point).
pub fn is_device_id(s: &str) -> bool {
    b32::decode_fixed::<32>(s).ok().and_then(|pk| VerifyingKey::from_bytes(&pk).ok()).is_some()
}

// ---------------------------------------------------------------------------------------------------------------------
// Secrets file

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretsFile {
    schema_version: u32,
    device_id: String,
    box_pub: String,
    wrapped: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    secrets: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    nonce: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ct: Option<String>,
}

#[derive(Serialize, Deserialize, Zeroize)]
#[zeroize(drop)]
struct Secrets {
    sign: String,
    #[serde(rename = "box")]
    boxk: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    vault: Option<String>,
}

/// Result of loading the secrets file.
#[allow(clippy::large_enum_variant)]
pub enum Loaded {
    Ready(Identity),
    /// Wrapped and no/wrong wrap key: the public parts are known, nothing else works.
    Locked { device_id: String, box_pub: String },
}

impl fmt::Debug for Loaded {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Loaded::Ready(i) => write!(f, "Ready({i:?})"),
            Loaded::Locked { device_id, .. } => write!(f, "Locked({device_id})"),
        }
    }
}

/// Status of the secrets file as reported to the UI (never contains secrets).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    pub wrapped: bool,
    /// Unix permission bits as "0600", or None on Windows.
    pub key_file_mode: Option<String>,
}

pub fn secrets_path(dir: &Path) -> PathBuf {
    dir.join(SECRETS_FILE)
}

/// Load `<dir>/device.json`. `Ok(None)` when the file does not exist.
pub fn load(dir: &Path, wrap_key: Option<&[u8; 32]>) -> Result<Option<Loaded>> {
    let path = secrets_path(dir);
    let raw = match fs::read(&path) {
        Ok(b) => Zeroizing::new(b),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(Error::Io(format!("cannot read secrets file: {}", e.kind()))),
    };
    let file: SecretsFile = serde_json::from_slice(&raw).map_err(|_| Error::Corrupt("not valid JSON".into()))?;
    if file.schema_version != 1 {
        return Err(Error::Corrupt("unknown schemaVersion".into()));
    }
    if !is_device_id(&file.device_id) || b32::decode_fixed::<32>(&file.box_pub).is_err() {
        return Err(Error::Corrupt("bad public keys".into()));
    }
    let secrets_json: Zeroizing<Vec<u8>> = if file.wrapped {
        let (Some(nonce), Some(ct)) = (&file.nonce, &file.ct) else {
            return Err(Error::Corrupt("wrapped file without nonce/ct".into()));
        };
        let nonce: [u8; 24] =
            b64u_decode(nonce)?.try_into().map_err(|_| Error::Corrupt("bad nonce".into()))?;
        let ct = b64u_decode(ct).map_err(|_| Error::Corrupt("bad ct".into()))?;
        let Some(key) = wrap_key else {
            return Ok(Some(Loaded::Locked { device_id: file.device_id, box_pub: file.box_pub }));
        };
        let aead = XChaCha20Poly1305::new(key.into());
        match aead.decrypt(&XNonce::from(nonce), Payload { msg: &ct, aad: file.device_id.as_bytes() }) {
            Ok(p) => Zeroizing::new(p),
            Err(_) => return Ok(Some(Loaded::Locked { device_id: file.device_id, box_pub: file.box_pub })),
        }
    } else {
        let Some(s) = &file.secrets else { return Err(Error::Corrupt("plain file without secrets".into())) };
        Zeroizing::new(b64u_decode(s).map_err(|_| Error::Corrupt("bad secrets encoding".into()))?)
    };
    let secrets: Secrets =
        serde_json::from_slice(&secrets_json).map_err(|_| Error::Corrupt("bad secrets JSON".into()))?;
    let seed = Zeroizing::new(
        <[u8; 32]>::try_from(b64u_decode(&secrets.sign)?.as_slice()).map_err(|_| Error::Corrupt("bad sign key".into()))?,
    );
    let boxs = Zeroizing::new(
        <[u8; 32]>::try_from(b64u_decode(&secrets.boxk)?.as_slice()).map_err(|_| Error::Corrupt("bad box key".into()))?,
    );
    let vault = match &secrets.vault {
        Some(v) => Some(<[u8; 32]>::try_from(b64u_decode(v)?.as_slice()).map_err(|_| Error::Corrupt("bad vault key".into()))?),
        None => None,
    };
    let id = Identity::from_parts(&seed, &boxs, vault);
    if id.device_id() != file.device_id || id.box_pub() != file.box_pub {
        return Err(Error::Corrupt("public keys do not match secrets".into()));
    }
    Ok(Some(Loaded::Ready(id)))
}

/// Write `<dir>/device.json` atomically (tmp + rename), mode 0600, directory 0700. With a wrap key the secrets are
/// encrypted with XChaCha20-Poly1305 (aad = deviceId).
pub fn save(dir: &Path, id: &Identity, wrap_key: Option<&[u8; 32]>) -> Result<()> {
    ensure_private_dir(dir)?;
    let secrets = Secrets {
        sign: b64u_encode(id.signing_seed().as_ref()),
        boxk: b64u_encode(id.box_secret().as_ref()),
        vault: id.vault_key().map(|v| b64u_encode(v)),
    };
    let secrets_json = Zeroizing::new(serde_json::to_vec(&secrets).map_err(|e| Error::Invalid(e.to_string()))?);
    let device_id = id.device_id();
    let file = match wrap_key {
        Some(key) => {
            let nonce = random_array::<24>();
            let aead = XChaCha20Poly1305::new(key.into());
            let ct = aead
                .encrypt(&XNonce::from(nonce), Payload { msg: &secrets_json, aad: device_id.as_bytes() })
                .map_err(|_| Error::Invalid("encrypt failed".into()))?;
            SecretsFile {
                schema_version: 1,
                device_id,
                box_pub: id.box_pub(),
                wrapped: true,
                secrets: None,
                nonce: Some(b64u_encode(&nonce)),
                ct: Some(b64u_encode(&ct)),
            }
        }
        None => SecretsFile {
            schema_version: 1,
            device_id,
            box_pub: id.box_pub(),
            wrapped: false,
            secrets: Some(b64u_encode(&secrets_json)),
            nonce: None,
            ct: None,
        },
    };
    let mut bytes = Zeroizing::new(serde_json::to_vec_pretty(&file).map_err(|e| Error::Invalid(e.to_string()))?);
    bytes.push(b'\n');
    write_private_file(&secrets_path(dir), &bytes)
}

/// Load the identity, or create one only when no file exists. A plain file is re-written wrapped when a wrap key is
/// given. Returns the loaded state and whether it was just created.
pub fn load_or_create(dir: &Path, wrap_key: Option<&[u8; 32]>) -> Result<(Loaded, bool)> {
    tighten_permissions(dir);
    match load(dir, wrap_key)? {
        Some(Loaded::Ready(id)) => {
            if wrap_key.is_some() && !file_info(dir).map(|i| i.wrapped).unwrap_or(false) {
                save(dir, &id, wrap_key)?;
            }
            Ok((Loaded::Ready(id), false))
        }
        Some(locked) => Ok((locked, false)),
        None => {
            let id = Identity::generate();
            save(dir, &id, wrap_key)?;
            Ok((Loaded::Ready(id), true))
        }
    }
}

/// An existing identity dir/secrets file that is readable by group or others (copied by hand, restored from a backup,
/// a permissive umask on an old build) is put back to 0700/0600 before it is read. Best effort; the file content is
/// never changed. No-op on Windows and when nothing exists yet.
fn tighten_permissions(dir: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let fix = |p: &Path, want: u32| {
            if let Ok(m) = fs::symlink_metadata(p) {
                if !m.file_type().is_symlink() && m.permissions().mode() & 0o077 != 0 {
                    let _ = fs::set_permissions(p, fs::Permissions::from_mode(want));
                }
            }
        };
        fix(dir, 0o700);
        fix(&secrets_path(dir), 0o600);
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// Whether the file is wrapped and its permission bits (no secrets read).
pub fn file_info(dir: &Path) -> Option<FileInfo> {
    let path = secrets_path(dir);
    let raw = fs::read(&path).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    let wrapped = v.get("wrapped").and_then(|w| w.as_bool()).unwrap_or(false);
    Some(FileInfo { wrapped, key_file_mode: file_mode(&path) })
}

#[cfg(unix)]
pub fn file_mode(path: &Path) -> Option<String> {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path).ok().map(|m| format!("{:04o}", m.permissions().mode() & 0o7777))
}

#[cfg(not(unix))]
pub fn file_mode(_path: &Path) -> Option<String> {
    None
}

/// Create `dir` (and parents) and make it 0700 on Unix.
pub fn ensure_private_dir(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir).map_err(|e| Error::Io(format!("cannot create directory: {}", e.kind())))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| Error::Io(format!("cannot chmod directory: {}", e.kind())))?;
    }
    Ok(())
}

/// Atomic write: `<path>.tmp-<random>` created 0600, written, fsynced, renamed over `path`, directory fsynced.
pub fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().ok_or_else(|| Error::Io("no parent directory".into()))?;
    let name = path.file_name().and_then(|n| n.to_str()).ok_or_else(|| Error::Io("bad file name".into()))?;
    let tmp = dir.join(format!(".{name}.tmp-{}", crate::hex_encode(&random_array::<6>())));
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let res = (|| -> std::io::Result<()> {
        let mut f = opts.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, path)?;
        #[cfg(unix)]
        {
            if let Ok(d) = fs::File::open(dir) {
                let _ = d.sync_all();
            }
        }
        Ok(())
    })();
    if let Err(e) = res {
        let _ = fs::remove_file(&tmp);
        return Err(Error::Io(format!("cannot write file: {}", e.kind())));
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------------------------------
// Profile (not secret): name, platform, kind shown to other devices.

pub const PLATFORMS: [&str; 5] = ["linux", "win32", "android", "ios", "darwin"];
pub const KINDS: [&str; 4] = ["desktop", "headless", "phone", "tablet"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub schema_version: u32,
    pub name: String,
    pub platform: String,
    pub kind: String,
}

/// Invisible characters that can make a name read differently from what it is (bidi overrides/isolates/marks and
/// zero-width spaces), e.g. "Aidan's phone" spoofed in the pairing prompt. ZWJ/ZWNJ (emoji sequences, some scripts)
/// stay allowed.
pub(crate) fn is_spoofing_char(c: char) -> bool {
    matches!(c, '\u{061C}' | '\u{200B}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
}

/// 1..40 characters, no control characters, no bidi/zero-width spoofing characters, not only whitespace.
pub fn valid_name(name: &str) -> bool {
    let n = name.chars().count();
    (1..=40).contains(&n) && !name.chars().any(|c| c.is_control() || is_spoofing_char(c)) && !name.trim().is_empty()
}

impl Profile {
    pub fn validate(&self) -> Result<()> {
        if !valid_name(&self.name) {
            return Err(Error::Invalid("name must be 1..40 characters".into()));
        }
        if !PLATFORMS.contains(&self.platform.as_str()) {
            return Err(Error::Invalid("unknown platform".into()));
        }
        if !KINDS.contains(&self.kind.as_str()) {
            return Err(Error::Invalid("unknown kind".into()));
        }
        Ok(())
    }

    pub fn load(dir: &Path) -> Result<Option<Profile>> {
        match fs::read(dir.join(PROFILE_FILE)) {
            Ok(b) => {
                let p: Profile = serde_json::from_slice(&b).map_err(|_| Error::Invalid("bad profile.json".into()))?;
                p.validate()?;
                Ok(Some(p))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(Error::Io(format!("cannot read profile: {}", e.kind()))),
        }
    }

    pub fn save(&self, dir: &Path) -> Result<()> {
        self.validate()?;
        ensure_private_dir(dir)?;
        let mut b = serde_json::to_vec_pretty(self).map_err(|e| Error::Invalid(e.to_string()))?;
        b.push(b'\n');
        write_private_file(&dir.join(PROFILE_FILE), &b)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sign_verify_roundtrip_and_tamper() {
        let id = Identity::generate();
        let msg = b"hello group";
        let sig = id.sign(msg);
        verify(&id.device_id(), msg, &sig).unwrap();
        let mut bad = sig;
        bad[10] ^= 1;
        assert!(verify(&id.device_id(), msg, &bad).is_err());
        assert!(verify(&id.device_id(), b"hello groun", &sig).is_err());
        let other = Identity::generate();
        assert!(verify(&other.device_id(), msg, &sig).is_err());
        assert_eq!(id.device_id().len(), 52);
        assert!(is_device_id(&id.device_id()));
    }

    #[cfg(unix)]
    #[test]
    fn key_file_mode_0600_dir_0700() {
        let t = tempfile::tempdir().unwrap();
        let dir = t.path().join("identity");
        let (l, created) = load_or_create(&dir, None).unwrap();
        assert!(created);
        assert!(matches!(l, Loaded::Ready(_)));
        assert_eq!(file_mode(&secrets_path(&dir)).as_deref(), Some("0600"));
        assert_eq!(file_mode(&dir).as_deref(), Some("0700"));
        // No temp files left behind.
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    }

    #[test]
    fn load_same_identity_twice() {
        let t = tempfile::tempdir().unwrap();
        let (Loaded::Ready(a), _) = load_or_create(t.path(), None).unwrap() else { panic!() };
        let (Loaded::Ready(b), created) = load_or_create(t.path(), None).unwrap() else { panic!() };
        assert!(!created);
        assert_eq!(a.device_id(), b.device_id());
        assert_eq!(a.box_pub(), b.box_pub());
    }

    #[test]
    fn corrupt_file_is_an_error_and_untouched() {
        let t = tempfile::tempdir().unwrap();
        let p = secrets_path(t.path());
        for garbage in [&b"{not json"[..], b"{\"schemaVersion\":1}", b""] {
            fs::write(&p, garbage).unwrap();
            assert!(matches!(load_or_create(t.path(), None), Err(Error::Corrupt(_))));
            assert_eq!(fs::read(&p).unwrap(), garbage);
        }
        // Valid JSON whose secrets do not match its public keys.
        load_or_create(&t.path().join("x"), None).unwrap();
        let mut v: serde_json::Value = serde_json::from_slice(&fs::read(secrets_path(&t.path().join("x"))).unwrap()).unwrap();
        v["deviceId"] = serde_json::json!(Identity::generate().device_id());
        let s = serde_json::to_vec(&v).unwrap();
        fs::write(&p, &s).unwrap();
        assert!(matches!(load(t.path(), None), Err(Error::Corrupt(_))));
        assert_eq!(fs::read(&p).unwrap(), s);
    }

    #[test]
    fn wrapped_file_without_key_is_locked() {
        let t = tempfile::tempdir().unwrap();
        let key = random_array::<32>();
        let (Loaded::Ready(id), _) = load_or_create(t.path(), Some(&key)).unwrap() else { panic!() };
        let raw = fs::read_to_string(secrets_path(t.path())).unwrap();
        assert!(raw.contains("\"wrapped\": true"));
        assert!(!raw.contains(&b64u_encode(id.signing_seed().as_ref())));
        assert!(file_info(t.path()).unwrap().wrapped);
        // No key: locked, never a new identity.
        let (l, created) = load_or_create(t.path(), None).unwrap();
        assert!(!created);
        match l {
            Loaded::Locked { device_id, .. } => assert_eq!(device_id, id.device_id()),
            _ => panic!("expected locked"),
        }
        // Wrong key: locked as well; file unchanged.
        let (l, _) = load_or_create(t.path(), Some(&random_array::<32>())).unwrap();
        assert!(matches!(l, Loaded::Locked { .. }));
        assert_eq!(fs::read_to_string(secrets_path(t.path())).unwrap(), raw);
        // Right key: same identity.
        let (Loaded::Ready(again), _) = load_or_create(t.path(), Some(&key)).unwrap() else { panic!() };
        assert_eq!(again.device_id(), id.device_id());
    }

    #[test]
    fn plain_file_upgraded_when_wrap_key_given() {
        let t = tempfile::tempdir().unwrap();
        let (Loaded::Ready(id), _) = load_or_create(t.path(), None).unwrap() else { panic!() };
        assert!(!file_info(t.path()).unwrap().wrapped);
        let key = random_array::<32>();
        let (Loaded::Ready(b), _) = load_or_create(t.path(), Some(&key)).unwrap() else { panic!() };
        assert_eq!(b.device_id(), id.device_id());
        assert!(file_info(t.path()).unwrap().wrapped);
    }

    #[test]
    fn debug_redacts() {
        let mut id = Identity::generate();
        id.set_vault_key([9u8; 32]);
        let d = format!("{id:?}");
        assert!(d.contains(&id.device_id()));
        assert!(!d.contains(&b64u_encode(id.signing_seed().as_ref())));
        assert!(!d.contains(&crate::hex_encode(id.signing_seed().as_ref())));
        assert!(!d.contains("9, 9, 9"));
    }

    #[test]
    fn profile_validation() {
        let t = tempfile::tempdir().unwrap();
        let p = Profile { schema_version: 1, name: "Living room PC".into(), platform: "linux".into(), kind: "desktop".into() };
        p.save(t.path()).unwrap();
        assert_eq!(Profile::load(t.path()).unwrap().unwrap(), p);
        assert!(Profile { name: "".into(), ..p.clone() }.validate().is_err());
        assert!(Profile { name: "x".repeat(41), ..p.clone() }.validate().is_err());
        assert!(Profile { name: "a\nb".into(), ..p.clone() }.validate().is_err());
        assert!(Profile { platform: "beos".into(), ..p.clone() }.validate().is_err());
    }

    #[test]
    fn names_with_bidi_or_zero_width_spoofing_are_refused() {
        for bad in ["Aidan\u{202E}enohp", "\u{2067}phone", "a\u{200F}b", "a\u{200B}b", "\u{FEFF}PC", "x\u{061C}y", "\u{2060}"] {
            assert!(!valid_name(bad), "{bad:?} should be refused");
        }
        // Ordinary Unicode, emoji with ZWJ and non-Latin scripts stay allowed.
        for good in ["Living room PC", "Aidan's phone", "Café", "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467} TV", "居間のPC", "غرفة المعيشة"] {
            assert!(valid_name(good), "{good:?} should be allowed");
        }
    }

    #[cfg(unix)]
    #[test]
    fn loose_permissions_are_tightened_on_load() {
        use std::os::unix::fs::PermissionsExt;
        let t = tempfile::tempdir().unwrap();
        let dir = t.path().join("identity");
        let (Loaded::Ready(id), _) = load_or_create(&dir, None).unwrap() else { panic!() };
        let before = fs::read(secrets_path(&dir)).unwrap();
        fs::set_permissions(secrets_path(&dir), fs::Permissions::from_mode(0o644)).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        let (Loaded::Ready(again), created) = load_or_create(&dir, None).unwrap() else { panic!() };
        assert!(!created);
        assert_eq!(again.device_id(), id.device_id());
        assert_eq!(file_mode(&secrets_path(&dir)).as_deref(), Some("0600"));
        assert_eq!(file_mode(&dir).as_deref(), Some("0700"));
        assert_eq!(fs::read(secrets_path(&dir)).unwrap(), before, "content untouched");
    }
}
