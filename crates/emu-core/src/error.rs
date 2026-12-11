//! Error type for emu-core. Messages never contain secret material.

use std::fmt;

#[derive(Debug)]
pub enum Error {
    /// File system error (message only, never file contents).
    Io(String),
    /// The secrets file exists but cannot be parsed. It is left untouched; a new identity is never made.
    Corrupt(String),
    /// The secrets file is wrapped and no (or a wrong) wrap key was given.
    Locked,
    /// Malformed input (frame, op, QR text, JSON).
    Invalid(String),
    /// Canonical JSON could not be produced (float, huge integer).
    Canon(String),
    /// A signature or MAC did not verify.
    BadSignature,
    /// A received HLC is more than 24 h ahead of local wall time.
    ClockSkew,
    /// A size or count limit was hit.
    Limit(String),
    /// Group rule broken (unknown signer, second create, wrong group id, ...).
    Group(String),
    /// Pairing protocol error.
    Pair(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Io(m) => write!(f, "io: {m}"),
            Error::Corrupt(m) => write!(f, "corrupt secrets file: {m}"),
            Error::Locked => write!(f, "secrets are locked (wrap key missing or wrong)"),
            Error::Invalid(m) => write!(f, "invalid: {m}"),
            Error::Canon(m) => write!(f, "canonical json: {m}"),
            Error::BadSignature => write!(f, "bad signature"),
            Error::ClockSkew => write!(f, "clock_skew"),
            Error::Limit(m) => write!(f, "limit: {m}"),
            Error::Group(m) => write!(f, "group: {m}"),
            Error::Pair(m) => write!(f, "pair: {m}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e.kind().to_string())
    }
}

impl Error {
    /// Short machine code for control-socket errors.
    pub fn code(&self) -> &'static str {
        match self {
            Error::Io(_) => "io",
            Error::Corrupt(_) => "corrupt",
            Error::Locked => "locked",
            Error::Invalid(_) => "invalid",
            Error::Canon(_) => "canon",
            Error::BadSignature => "bad_signature",
            Error::ClockSkew => "clock_skew",
            Error::Limit(_) => "limit",
            Error::Group(_) => "group",
            Error::Pair(_) => "pair",
        }
    }
}

pub type Result<T> = std::result::Result<T, Error>;
