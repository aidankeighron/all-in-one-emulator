//! Network settings (`<configDir>/netd/settings.json`) and this device's own Tailscale addresses.
//!
//! `relays`: `"off"` (default, owner decision 2026-12-11: LAN + Tailscale/manual addresses), `"default"` (n0's public
//! relays, one setting away, no re-pairing) or a list of the owner's own `iroh-relay` URLs. `manualAddrs`: extra
//! addresses of this device (`ip` or `ip:port`; a bare ip gets netd's UDP port) advertised to the group.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::net::{IpAddr, SocketAddr};
use std::path::Path;

pub const MAX_RELAYS: usize = 8;
pub const MAX_MANUAL: usize = 16;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum Relays {
    Mode(String), // "off" | "default"
    Urls(Vec<String>),
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub schema_version: u32,
    pub relays: Relays,
    pub manual_addrs: Vec<String>,
    pub pause_while_playing: bool,
    /// UDP port of the iroh endpoint, kept stable across restarts (port forwarding, manual addresses). 0 = any.
    #[serde(default)]
    pub port: u16,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { schema_version: 1, relays: Relays::Mode("off".into()), manual_addrs: vec![], pause_while_playing: true, port: 0 }
    }
}

impl Settings {
    pub fn load(dir: &Path) -> Settings {
        let s = std::fs::read(dir.join("settings.json")).ok().and_then(|r| serde_json::from_slice::<Settings>(&r).ok());
        match s {
            Some(s) if s.validate().is_ok() => s,
            _ => Settings::default(),
        }
    }

    pub fn save(&self, dir: &Path) -> Result<(), String> {
        crate::files::write_json(&dir.join("settings.json"), &serde_json::to_value(self).unwrap_or(Value::Null))
    }

    pub fn validate(&self) -> Result<(), String> {
        match &self.relays {
            Relays::Mode(m) if m == "off" || m == "default" => {}
            Relays::Mode(_) => return Err("relays must be \"off\", \"default\" or a list of relay URLs".into()),
            Relays::Urls(v) => {
                if v.is_empty() || v.len() > MAX_RELAYS {
                    return Err(format!("1..{MAX_RELAYS} relay URLs"));
                }
                for u in v {
                    if !u.starts_with("https://") || !emu_core::addrs::valid_relay_url(u) || u.parse::<iroh::RelayUrl>().is_err() {
                        return Err("relay URLs must be https:// URLs".into());
                    }
                }
            }
        }
        if self.manual_addrs.len() > MAX_MANUAL {
            return Err(format!("at most {MAX_MANUAL} manual addresses"));
        }
        for a in &self.manual_addrs {
            if a.parse::<SocketAddr>().is_err() && a.parse::<IpAddr>().is_err() {
                return Err("manual addresses must be an IP address or IP:port".into());
            }
        }
        Ok(())
    }

    /// Apply a `settings.set` request (only the fields present). Returns whether the endpoint must be rebuilt.
    pub fn update(&mut self, p: &Value) -> Result<bool, String> {
        let mut next = self.clone();
        if let Some(r) = p.get("relays") {
            next.relays = serde_json::from_value(r.clone()).map_err(|_| "relays must be \"off\", \"default\" or a list of relay URLs".to_string())?;
        }
        if let Some(m) = p.get("manualAddrs") {
            next.manual_addrs = serde_json::from_value::<Vec<String>>(m.clone()).map_err(|_| "manualAddrs must be a list".to_string())?.into_iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
        }
        if let Some(b) = p.get("pauseWhilePlaying") {
            next.pause_while_playing = b.as_bool().ok_or("pauseWhilePlaying must be true or false")?;
        }
        next.validate()?;
        let rebuild = next.relays != self.relays;
        *self = next;
        Ok(rebuild)
    }

    pub fn view(&self) -> Value {
        json!({ "relays": self.relays, "manualAddrs": self.manual_addrs, "pauseWhilePlaying": self.pause_while_playing, "port": self.port })
    }

    pub fn relay_mode(&self) -> iroh::RelayMode {
        match &self.relays {
            Relays::Mode(m) if m == "default" => iroh::RelayMode::Default,
            Relays::Urls(v) => iroh::RelayMode::custom(v.iter().filter_map(|u| u.parse().ok())),
            _ => iroh::RelayMode::Disabled,
        }
    }

    /// Manual addresses as socket addresses (bare IPs get `port`).
    pub fn manual_socket_addrs(&self, port: u16) -> Vec<String> {
        self.manual_addrs
            .iter()
            .filter_map(|a| a.parse::<SocketAddr>().ok().or_else(|| a.parse::<IpAddr>().ok().map(|ip| SocketAddr::new(ip, port))))
            .map(|a| a.to_string())
            .collect()
    }
}

/// Is `ip` a Tailscale address (100.64.0.0/10 CGNAT range Tailscale uses, or its fd7a:115c:a1e0::/48 ULA)?
pub fn is_tailscale_ip(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 100 && (o[1] & 0xc0) == 64
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
        }
    }
}

/// This device's Tailscale addresses (by range, or any address on an interface named `tailscale*`), with the
/// endpoint's port, so paired devices can dial them directly over the tailnet.
pub fn tailscale_addrs(port_v4: u16, port_v6: u16) -> Vec<String> {
    let Ok(ifs) = if_addrs::get_if_addrs() else { return vec![] };
    let mut out = vec![];
    for i in ifs {
        let ip = i.ip();
        if ip.is_loopback() {
            continue;
        }
        if is_tailscale_ip(&ip) || i.name.to_ascii_lowercase().starts_with("tailscale") {
            let port = if ip.is_ipv4() { port_v4 } else { port_v6 };
            if port != 0 {
                out.push(SocketAddr::new(ip, port).to_string());
            }
        }
    }
    out.sort();
    out.dedup();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_and_updates() {
        let s = Settings::default();
        assert_eq!(s.relays, Relays::Mode("off".into()));
        assert!(s.pause_while_playing);
        assert!(matches!(s.relay_mode(), iroh::RelayMode::Disabled));
        let mut s2 = s.clone();
        assert!(s2.update(&json!({ "relays": "default" })).unwrap());
        assert!(matches!(s2.relay_mode(), iroh::RelayMode::Default));
        assert!(!s2.update(&json!({ "manualAddrs": ["100.100.1.2", " 203.0.113.5:4433 "], "pauseWhilePlaying": false })).unwrap());
        assert_eq!(s2.manual_socket_addrs(7000), vec!["100.100.1.2:7000".to_string(), "203.0.113.5:4433".into()]);
        assert!(s2.update(&json!({ "relays": ["https://relay.example.org"] })).unwrap());
        for bad in [json!({ "relays": "sometimes" }), json!({ "relays": ["http://x"] }), json!({ "relays": [] }), json!({ "manualAddrs": ["example.org"] }), json!({ "pauseWhilePlaying": 1 })] {
            let before = s2.clone();
            assert!(s2.update(&bad).is_err(), "{bad}");
            assert_eq!(s2, before, "a refused update changes nothing");
        }
    }

    #[test]
    fn tailscale_ranges() {
        for ok in ["100.64.0.1", "100.101.102.103", "100.127.255.254", "fd7a:115c:a1e0::1"] {
            assert!(is_tailscale_ip(&ok.parse().unwrap()), "{ok}");
        }
        for no in ["100.63.255.255", "100.128.0.1", "192.168.1.2", "fd7a:115c:a1e1::1", "10.0.0.1"] {
            assert!(!is_tailscale_ip(&no.parse().unwrap()), "{no}");
        }
        let _ = tailscale_addrs(1, 1); // runs on any host without panicking
    }
}
