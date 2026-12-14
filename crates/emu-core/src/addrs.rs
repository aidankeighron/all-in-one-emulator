//! Signed `AddrInfo`: where a device can be reached (home relay URL, direct addresses incl. Tailscale, manual
//! addresses). Gossiped inside the group over `sync/1` so a device can be dialled away from home without any public
//! address lookup. Signature: `"emumenu-addrs-v1\0" || canon(info without sig)` by the device.

use crate::{b64u_decode, b64u_encode, canon, identity, Error, Result};
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;

pub const MAX_ADDRS: usize = 32;
const CONTEXT: &[u8] = b"emumenu-addrs-v1\0";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AddrInfo {
    pub device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_url: Option<String>,
    pub direct: Vec<String>,
    pub manual: Vec<String>,
    /// Wall-clock ms when signed; the newest wins.
    pub at: u64,
    pub sig: String,
}

/// A relay URL we accept from the group: `https://` or `http://`, printable, at most 200 chars.
pub fn valid_relay_url(s: &str) -> bool {
    s.len() <= 200 && (s.starts_with("https://") || s.starts_with("http://")) && s.bytes().all(|c| c.is_ascii_graphic())
}

impl AddrInfo {
    fn signing_bytes(&self) -> Result<Vec<u8>> {
        let mut v = serde_json::to_value(self).map_err(|e| Error::Canon(e.to_string()))?;
        v.as_object_mut().expect("object").remove("sig");
        let mut out = CONTEXT.to_vec();
        out.extend(canon::to_vec(&v)?);
        Ok(out)
    }

    pub fn sign(id: &identity::Identity, relay_url: Option<String>, mut direct: Vec<String>, mut manual: Vec<String>, at: u64) -> Result<AddrInfo> {
        direct.sort();
        direct.dedup();
        manual.sort();
        manual.dedup();
        let mut a = AddrInfo { device_id: id.device_id(), relay_url, direct, manual, at, sig: String::new() };
        a.check_shape()?;
        a.sig = b64u_encode(&id.sign(&a.signing_bytes()?));
        Ok(a)
    }

    fn check_shape(&self) -> Result<()> {
        let bad = |m: &str| Err(Error::Invalid(format!("addrs: {m}")));
        if !identity::is_device_id(&self.device_id) {
            return bad("deviceId");
        }
        if self.direct.len() > MAX_ADDRS || self.manual.len() > MAX_ADDRS {
            return bad("too many");
        }
        if self.direct.iter().chain(&self.manual).any(|a| a.parse::<SocketAddr>().is_err()) {
            return bad("address");
        }
        if self.relay_url.as_deref().is_some_and(|u| !valid_relay_url(u)) {
            return bad("relayUrl");
        }
        if self.at > canon::MAX_INT {
            return bad("at");
        }
        Ok(())
    }

    pub fn verify(&self) -> Result<()> {
        self.check_shape()?;
        let sig = b64u_decode(&self.sig).map_err(|_| Error::BadSignature)?;
        identity::verify(&self.device_id, &self.signing_bytes()?, &sig)
    }

    /// Every socket address to try (direct first, then manual), deduplicated.
    pub fn socket_addrs(&self) -> Vec<SocketAddr> {
        let mut v: Vec<SocketAddr> = self.direct.iter().chain(&self.manual).filter_map(|a| a.parse().ok()).collect();
        v.dedup();
        v
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::Identity;

    #[test]
    fn sign_verify_and_limits() {
        let id = Identity::generate();
        let a = AddrInfo::sign(&id, Some("https://relay.example.org./".into()), vec!["192.168.1.5:4000".into(), "100.101.1.2:4000".into(), "192.168.1.5:4000".into()], vec!["203.0.113.9:4000".into()], 1_700_000_000_000).unwrap();
        assert_eq!(a.direct.len(), 2, "deduplicated");
        a.verify().unwrap();
        let back: AddrInfo = serde_json::from_str(&serde_json::to_string(&a).unwrap()).unwrap();
        back.verify().unwrap();
        let mut t = a.clone();
        t.direct.push("10.0.0.1:1".into());
        assert!(matches!(t.verify(), Err(Error::BadSignature)));
        let mut t = a.clone();
        t.device_id = Identity::generate().device_id();
        assert!(t.verify().is_err());
        assert!(AddrInfo::sign(&id, None, vec!["not an addr".into()], vec![], 1).is_err());
        assert!(AddrInfo::sign(&id, Some("javascript:x".into()), vec![], vec![], 1).is_err());
        assert!(AddrInfo::sign(&id, None, (0..33).map(|i| format!("10.0.0.{i}:1")).collect(), vec![], 1).is_err());
        assert_eq!(a.socket_addrs().len(), 3);
    }
}
