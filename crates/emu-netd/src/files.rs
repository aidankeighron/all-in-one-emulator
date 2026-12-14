//! Small file helpers for `<configDir>/netd/*` (atomic, private: dir 0700, files 0600).

use serde_json::Value;
use std::path::Path;

pub fn write_json(path: &Path, v: &Value) -> Result<(), String> {
    write_bytes(path, &serde_json::to_vec(v).map_err(|e| e.to_string())?)
}

pub fn write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        emu_core::identity::ensure_private_dir(dir).map_err(|e| e.to_string())?;
    }
    emu_core::identity::write_private_file(path, bytes).map_err(|e| e.to_string())
}

pub fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}
