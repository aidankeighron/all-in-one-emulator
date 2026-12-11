//! Hybrid logical clock. Text form `"<ms 13 digits>.<counter 4 digits>.<deviceId>"`, which sorts correctly as a
//! string (fixed widths), so HLCs can be compared without parsing. A received HLC more than 24 h ahead of local wall
//! time is refused (`ClockSkew`).

use crate::{b32, Error, Result};
use std::cmp::Ordering;
use std::fmt;

/// How far ahead of local wall time a received HLC may be.
pub const MAX_SKEW_MS: u64 = 24 * 60 * 60 * 1000;
const MAX_MS: u64 = 9_999_999_999_999;
const MAX_COUNTER: u16 = 9999;

#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub struct Hlc {
    pub ms: u64,
    pub counter: u16,
    pub device: String,
}

impl Hlc {
    pub fn parse(s: &str) -> Result<Hlc> {
        let bad = || Error::Invalid("bad hlc".into());
        let b = s.as_bytes();
        if b.len() < 13 + 1 + 4 + 1 + 1 || b[13] != b'.' || b[18] != b'.' {
            return Err(bad());
        }
        let ms_s = &s[..13];
        let c_s = &s[14..18];
        if !ms_s.bytes().all(|c| c.is_ascii_digit()) || !c_s.bytes().all(|c| c.is_ascii_digit()) {
            return Err(bad());
        }
        let device = &s[19..];
        b32::decode_fixed::<32>(device).map_err(|_| bad())?;
        Ok(Hlc { ms: ms_s.parse().map_err(|_| bad())?, counter: c_s.parse().map_err(|_| bad())?, device: device.to_string() })
    }
}

impl fmt::Display for Hlc {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:013}.{:04}.{}", self.ms, self.counter, self.device)
    }
}

impl Ord for Hlc {
    fn cmp(&self, o: &Self) -> Ordering {
        (self.ms, self.counter, &self.device).cmp(&(o.ms, o.counter, &o.device))
    }
}
impl PartialOrd for Hlc {
    fn partial_cmp(&self, o: &Self) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}

/// Refuse an HLC that is more than 24 h ahead of `wall_ms`.
pub fn check_skew(h: &Hlc, wall_ms: u64) -> Result<()> {
    if h.ms > wall_ms.saturating_add(MAX_SKEW_MS) {
        return Err(Error::ClockSkew);
    }
    Ok(())
}

/// A device's clock. Wall time is passed in (tests inject it).
#[derive(Clone, Debug)]
pub struct Clock {
    device: String,
    last_ms: u64,
    last_counter: u16,
}

impl Clock {
    pub fn new(device: &str) -> Clock {
        Clock { device: device.to_string(), last_ms: 0, last_counter: 0 }
    }

    /// A new HLC, strictly greater than every HLC this clock issued or observed.
    pub fn now(&mut self, wall_ms: u64) -> Hlc {
        let wall = wall_ms.min(MAX_MS);
        if wall > self.last_ms {
            self.last_ms = wall;
            self.last_counter = 0;
        } else if self.last_counter < MAX_COUNTER {
            self.last_counter += 1;
        } else {
            self.last_ms += 1;
            self.last_counter = 0;
        }
        Hlc { ms: self.last_ms, counter: self.last_counter, device: self.device.clone() }
    }

    /// Merge a received HLC (after the skew check) so later local HLCs sort after it.
    pub fn observe(&mut self, h: &Hlc, wall_ms: u64) -> Result<()> {
        check_skew(h, wall_ms)?;
        if (h.ms, h.counter) > (self.last_ms, self.last_counter) {
            self.last_ms = h.ms;
            self.last_counter = h.counter;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dev(n: u8) -> String {
        b32::encode(&[n; 32])
    }

    #[test]
    fn format_parse_roundtrip() {
        let h = Hlc { ms: 1_700_000_000_123, counter: 7, device: dev(1) };
        let s = h.to_string();
        assert!(s.starts_with("1700000000123.0007."));
        assert_eq!(Hlc::parse(&s).unwrap(), h);
        assert!(Hlc::parse("1700000000123.7.x").is_err());
        assert!(Hlc::parse(&format!("170000000012.0007.{}", dev(1))).is_err());
        assert!(Hlc::parse(&format!("1700000000123.0007.{}", "short")).is_err());
    }

    #[test]
    fn monotonic_even_when_wall_goes_back() {
        let mut c = Clock::new(&dev(1));
        let mut prev = c.now(1_000);
        for wall in [1_000, 999, 500, 1_001, 1_001, 0] {
            let h = c.now(wall);
            assert!(h > prev, "{h} > {prev}");
            assert!(h.to_string() > prev.to_string(), "string order matches");
            prev = h;
        }
    }

    #[test]
    fn counter_overflow_bumps_ms() {
        let mut c = Clock::new(&dev(1));
        let mut prev = c.now(5);
        for _ in 0..20_000 {
            let h = c.now(5);
            assert!(h > prev);
            prev = h;
        }
        assert!(prev.ms > 5);
    }

    #[test]
    fn merge_observed() {
        let mut a = Clock::new(&dev(1));
        let remote = Hlc { ms: 10_000, counter: 3, device: dev(2) };
        a.observe(&remote, 9_000).unwrap();
        let h = a.now(9_000);
        assert!(h > remote);
        assert_eq!((h.ms, h.counter), (10_000, 4));
    }

    #[test]
    fn skew_limit() {
        let mut a = Clock::new(&dev(1));
        let wall = 1_000_000_000_000;
        let ok = Hlc { ms: wall + MAX_SKEW_MS, counter: 0, device: dev(2) };
        let bad = Hlc { ms: wall + MAX_SKEW_MS + 1, counter: 0, device: dev(2) };
        assert!(a.observe(&ok, wall).is_ok());
        assert!(matches!(a.observe(&bad, wall), Err(Error::ClockSkew)));
    }
}
