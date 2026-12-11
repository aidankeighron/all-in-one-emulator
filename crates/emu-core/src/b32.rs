//! RFC 4648 base32, lower case, no padding. Decoding is strict: lower case only, no padding, and the unused trailing
//! bits must be zero (so every byte string has exactly one text form; ids compare as strings).

use crate::{Error, Result};

const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

pub fn encode(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() * 8).div_ceil(5));
    let mut buf: u32 = 0;
    let mut bits = 0u32;
    for &b in data {
        buf = (buf << 8) | b as u32;
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[((buf >> bits) & 31) as usize] as char);
        }
        buf &= (1 << bits) - 1;
    }
    if bits > 0 {
        out.push(ALPHABET[((buf << (5 - bits)) & 31) as usize] as char);
    }
    out
}

pub fn decode(s: &str) -> Result<Vec<u8>> {
    let bad = || Error::Invalid("bad base32".into());
    // Valid unpadded lengths mod 8: 0, 2, 4, 5, 7.
    if matches!(s.len() % 8, 1 | 3 | 6) {
        return Err(bad());
    }
    let mut out = Vec::with_capacity(s.len() * 5 / 8);
    let mut buf: u32 = 0;
    let mut bits = 0u32;
    for c in s.bytes() {
        let v = match c {
            b'a'..=b'z' => c - b'a',
            b'2'..=b'7' => c - b'2' + 26,
            _ => return Err(bad()),
        } as u32;
        buf = (buf << 5) | v;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    if buf != 0 {
        return Err(bad()); // non-zero trailing bits: not canonical
    }
    Ok(out)
}

/// Decode and require an exact byte length.
pub fn decode_fixed<const N: usize>(s: &str) -> Result<[u8; N]> {
    let v = decode(s)?;
    v.try_into().map_err(|_| Error::Invalid("bad base32 length".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc4648_vectors() {
        let v = [
            ("", ""),
            ("f", "my"),
            ("fo", "mzxq"),
            ("foo", "mzxw6"),
            ("foob", "mzxw6yq"),
            ("fooba", "mzxw6ytb"),
            ("foobar", "mzxw6ytboi"),
        ];
        for (plain, enc) in v {
            assert_eq!(encode(plain.as_bytes()), enc);
            assert_eq!(decode(enc).unwrap(), plain.as_bytes());
        }
    }

    #[test]
    fn strict_decode() {
        assert!(decode("MZXW6").is_err()); // upper case
        assert!(decode("mzxw6=").is_err()); // padding
        assert!(decode("my").is_ok());
        assert!(decode("mz").is_err()); // non-zero trailing bits
        assert!(decode("my1").is_err());
        assert!(decode("m").is_err()); // impossible length
        assert!(decode("mzxr").is_err()); // non-zero trailing bits ("mzxq" is canonical)
    }

    #[test]
    fn key_length() {
        let k = [7u8; 32];
        let s = encode(&k);
        assert_eq!(s.len(), 52);
        assert_eq!(decode_fixed::<32>(&s).unwrap(), k);
        assert!(decode_fixed::<16>(&s).is_err());
    }

    #[test]
    fn roundtrip_random() {
        for n in 0..70 {
            let mut b = vec![0u8; n];
            crate::random_bytes(&mut b);
            assert_eq!(decode(&encode(&b)).unwrap(), b);
        }
    }
}
