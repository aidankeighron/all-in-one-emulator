//! LAN pairing advert `_emumenu-pair._udp` (crate `mdns-sd`). The TXT record carries only
//! `{ sessionId, deviceId, name, platform, kind }`; the service port is netd's iroh UDP port. Never the code.

use crate::testlan::{LanEntry, Session};
use mdns_sd::{ServiceDaemon, ServiceEvent};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub const SERVICE: &str = "_emumenu-pair._udp.local.";

pub struct Mdns {
    daemon: ServiceDaemon,
    registered: Option<String>,
    browsing: bool,
    found: Arc<Mutex<HashMap<String, LanEntry>>>,
}

impl Mdns {
    pub fn new() -> Option<Mdns> {
        match ServiceDaemon::new() {
            Ok(daemon) => Some(Mdns { daemon, registered: None, browsing: false, found: Arc::new(Mutex::new(HashMap::new())) }),
            Err(e) => {
                crate::log::line("warn", &format!("mDNS unavailable: {e}"));
                None
            }
        }
    }

    pub fn advertise(&mut self, s: &Session, port: u16) -> Result<(), String> {
        let props = [
            ("sessionId", s.session_id.as_str()),
            ("deviceId", s.device_id.as_str()),
            ("name", s.name.as_str()),
            ("platform", s.platform.as_str()),
            ("kind", s.kind.as_str()),
        ];
        let host = format!("emumenu-{}.local.", s.session_id);
        let info = mdns_sd::ServiceInfo::new(SERVICE, &s.session_id, &host, "", port, &props[..])
            .map_err(|e| e.to_string())?
            .enable_addr_auto();
        let full = info.get_fullname().to_string();
        self.daemon.register(info).map_err(|e| e.to_string())?;
        self.registered = Some(full);
        Ok(())
    }

    pub fn withdraw(&mut self) {
        if let Some(full) = self.registered.take() {
            let _ = self.daemon.unregister(&full);
        }
    }

    /// Sessions seen on the LAN (starts browsing on first use).
    pub fn sessions(&mut self) -> Vec<LanEntry> {
        if !self.browsing {
            if let Ok(rx) = self.daemon.browse(SERVICE) {
                self.browsing = true;
                let found = self.found.clone();
                std::thread::spawn(move || {
                    while let Ok(ev) = rx.recv() {
                        match ev {
                            ServiceEvent::ServiceResolved(info) => {
                                let get = |k: &str| info.get_property_val_str(k).unwrap_or("").to_string();
                                let session = Session { session_id: get("sessionId"), device_id: get("deviceId"), name: get("name"), platform: get("platform"), kind: get("kind") };
                                if !session.is_valid() {
                                    continue;
                                }
                                let port = info.get_port();
                                let addrs = info.get_addresses().iter().map(|ip| std::net::SocketAddr::new(ip.to_ip_addr(), port).to_string()).collect();
                                let mut f = found.lock().unwrap_or_else(|p| p.into_inner());
                                if f.len() < crate::testlan::MAX_LAN_SESSIONS || f.contains_key(info.get_fullname()) {
                                    f.insert(info.get_fullname().to_string(), LanEntry { session, addrs });
                                }
                            }
                            ServiceEvent::ServiceRemoved(_, full) => {
                                found.lock().unwrap_or_else(|p| p.into_inner()).remove(&full);
                            }
                            ServiceEvent::SearchStopped(_) => break,
                            _ => {}
                        }
                    }
                });
            }
        }
        let mut v: Vec<LanEntry> = self.found.lock().unwrap_or_else(|p| p.into_inner()).values().cloned().collect();
        v.sort_by(|a, b| a.session.name.cmp(&b.session.name));
        v.truncate(crate::testlan::MAX_LAN_SESSIONS);
        v
    }

    pub fn shutdown(mut self) {
        self.withdraw();
        let _ = self.daemon.shutdown();
    }
}
