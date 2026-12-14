//! emu-core: device identity, canonical JSON, group log, pairing, and the S6 data types (catalog, addresses,
//! state ops, transfer bookkeeping) and the S7 vault format for Emulator Menu.
//!
//! Pure library: no networking, no tokio (so the phone app can wrap it later). File I/O is limited to the identity
//! key file. Every type that holds a secret has a `Debug` impl that redacts it.

pub mod addrs;
pub mod b32;
pub mod canon;
pub mod catalog;
pub mod error;
pub mod group;
pub mod hlc;
pub mod identity;
pub mod pair;
pub mod stateops;
pub mod transfer;
pub mod vault;
pub mod wire;
pub mod wordlist;

pub use error::{Error, Result};

/// Fill `buf` with bytes from the OS RNG. Panics only if the OS RNG is unavailable (nothing safe to do then).
pub fn random_bytes(buf: &mut [u8]) {
    getrandom::fill(buf).expect("OS random number generator unavailable");
}

/// `N` random bytes from the OS RNG.
pub fn random_array<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    random_bytes(&mut b);
    b
}

/// base64url without padding (used for signatures, secrets, QR fields).
pub fn b64u_encode(data: &[u8]) -> String {
    data_encoding::BASE64URL_NOPAD.encode(data)
}

/// Strict base64url without padding.
pub fn b64u_decode(s: &str) -> Result<Vec<u8>> {
    data_encoding::BASE64URL_NOPAD
        .decode(s.as_bytes())
        .map_err(|_| Error::Invalid("bad base64url".into()))
}

/// Lower-case hex.
pub fn hex_encode(data: &[u8]) -> String {
    data_encoding::HEXLOWER.encode(data)
}

/// Strict hex (lower or upper case accepted).
pub fn hex_decode(s: &str) -> Result<Vec<u8>> {
    data_encoding::HEXLOWER_PERMISSIVE
        .decode(s.as_bytes())
        .map_err(|_| Error::Invalid("bad hex".into()))
}

/// SHA-256 of `data`.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    use sha2::Digest;
    sha2::Sha256::digest(data).into()
}
