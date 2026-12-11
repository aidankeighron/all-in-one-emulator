//! Logging to stderr. Callers pass fixed texts plus non-secret values (device ids, error kinds); this module adds a
//! last-line guard that drops any long base64url/hex run, so a mistake cannot leak a key, token or pairing secret.

/// Replace runs of 40+ base64url/hex characters that are not a 52-char device id with `[redacted]`.
/// (Device ids are public and useful in logs; anything else that long is treated as secret.)
pub fn redact(msg: &str) -> String {
    let mut out = String::with_capacity(msg.len());
    let mut run = String::new();
    let flush = |run: &mut String, out: &mut String| {
        let is_device_id = run.len() == 52 && run.bytes().all(|c| matches!(c, b'a'..=b'z' | b'2'..=b'7'));
        if run.len() >= 40 && !is_device_id {
            out.push_str("[redacted]");
        } else {
            out.push_str(run);
        }
        run.clear();
    };
    for c in msg.chars() {
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
            run.push(c);
        } else {
            flush(&mut run, &mut out);
            out.push(c);
        }
    }
    flush(&mut run, &mut out);
    out
}

pub fn line(level: &str, msg: &str) -> String {
    let msg = redact(msg);
    eprintln!("[emu-netd] {level} {msg}");
    msg
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_long_runs_but_keeps_device_ids() {
        let id = emu_core::b32::encode(&[1u8; 32]);
        let tok = "ab".repeat(32);
        let r = redact(&format!("peer {id} token {tok} short abc123"));
        assert!(r.contains(&id));
        assert!(!r.contains(&tok));
        assert!(r.contains("[redacted]"));
        assert!(r.contains("abc123"));
    }
}
