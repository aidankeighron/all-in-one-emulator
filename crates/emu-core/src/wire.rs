//! Frames: u32 big-endian length + payload, payload at most 1 MiB. Used for JSON messages on iroh streams.

use crate::{Error, Result};
use serde::{de::DeserializeOwned, Serialize};

/// Largest payload of one frame.
pub const MAX_FRAME: usize = 1 << 20;

/// Encode a payload as one frame.
pub fn encode(payload: &[u8]) -> Result<Vec<u8>> {
    if payload.len() > MAX_FRAME {
        return Err(Error::Limit("frame larger than 1 MiB".into()));
    }
    let mut out = Vec::with_capacity(4 + payload.len());
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

/// Encode a value as a JSON frame.
pub fn encode_json<T: Serialize>(t: &T) -> Result<Vec<u8>> {
    let p = serde_json::to_vec(t).map_err(|e| Error::Invalid(e.to_string()))?;
    encode(&p)
}

/// Payload length from a 4-byte header, checking the cap before anything is allocated.
pub fn payload_len(header: [u8; 4]) -> Result<usize> {
    let n = u32::from_be_bytes(header) as usize;
    if n > MAX_FRAME {
        return Err(Error::Limit("frame larger than 1 MiB".into()));
    }
    Ok(n)
}

/// Parse a JSON payload.
pub fn decode_json<T: DeserializeOwned>(payload: &[u8]) -> Result<T> {
    serde_json::from_slice(payload).map_err(|e| Error::Invalid(format!("bad frame: {}", e.classify_name())))
}

trait ClassifyName {
    fn classify_name(&self) -> &'static str;
}
impl ClassifyName for serde_json::Error {
    fn classify_name(&self) -> &'static str {
        match self.classify() {
            serde_json::error::Category::Io => "io",
            serde_json::error::Category::Syntax => "syntax",
            serde_json::error::Category::Data => "data",
            serde_json::error::Category::Eof => "eof",
        }
    }
}

/// Incremental decoder for a byte stream (push bytes, pop whole frames).
#[derive(Default)]
pub struct Decoder {
    buf: Vec<u8>,
}

impl Decoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    /// Next complete frame payload, `Ok(None)` if more bytes are needed, an error if the header announces > 1 MiB.
    pub fn next_frame(&mut self) -> Result<Option<Vec<u8>>> {
        if self.buf.len() < 4 {
            return Ok(None);
        }
        let n = payload_len([self.buf[0], self.buf[1], self.buf[2], self.buf[3]])?;
        if self.buf.len() < 4 + n {
            return Ok(None);
        }
        let payload = self.buf[4..4 + n].to_vec();
        self.buf.drain(..4 + n);
        Ok(Some(payload))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_split_bytes() {
        let a = encode(b"hello").unwrap();
        let b = encode_json(&serde_json::json!({"t": "x"})).unwrap();
        let all: Vec<u8> = a.iter().chain(b.iter()).copied().collect();
        let mut d = Decoder::new();
        let mut got = vec![];
        for byte in all {
            d.push(&[byte]);
            while let Some(f) = d.next_frame().unwrap() {
                got.push(f);
            }
        }
        assert_eq!(got[0], b"hello");
        assert_eq!(decode_json::<serde_json::Value>(&got[1]).unwrap()["t"], "x");
    }

    #[test]
    fn cap() {
        assert!(encode(&vec![0u8; MAX_FRAME]).is_ok());
        assert!(encode(&vec![0u8; MAX_FRAME + 1]).is_err());
        assert!(payload_len(((MAX_FRAME + 1) as u32).to_be_bytes()).is_err());
        let mut d = Decoder::new();
        d.push(&u32::MAX.to_be_bytes());
        assert!(d.next_frame().is_err());
    }

    #[test]
    fn empty_frame() {
        let mut d = Decoder::new();
        d.push(&encode(b"").unwrap());
        assert_eq!(d.next_frame().unwrap(), Some(vec![]));
        assert_eq!(d.next_frame().unwrap(), None);
    }
}
