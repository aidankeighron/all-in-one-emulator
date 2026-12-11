//! Canonical JSON for signatures: RFC 8785 (JCS) restricted to the subset we sign.
//!
//! Supported: objects, arrays, strings, booleans, null and integers with |n| <= 2^53. Floats (anything serde_json
//! holds as f64) and larger integers are rejected, so number formatting never differs between implementations. For
//! this subset the output is byte-identical to RFC 8785: object members sorted by the UTF-16 code units of their names,
//! no insignificant whitespace, strings escaped exactly like ECMAScript `JSON.stringify`.

use crate::{Error, Result};
use serde::Serialize;
use serde_json::Value;

/// Largest integer magnitude accepted (2^53).
pub const MAX_INT: u64 = 1 << 53;

/// Canonical bytes of a JSON value.
pub fn to_vec(v: &Value) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity(256);
    write_value(v, &mut out)?;
    Ok(out)
}

/// Canonical bytes of any serializable value (serialized to a `Value` first).
pub fn to_vec_of<T: Serialize>(t: &T) -> Result<Vec<u8>> {
    let v = serde_json::to_value(t).map_err(|e| Error::Canon(e.to_string()))?;
    to_vec(&v)
}

fn write_value(v: &Value, out: &mut Vec<u8>) -> Result<()> {
    match v {
        Value::Null => out.extend_from_slice(b"null"),
        Value::Bool(true) => out.extend_from_slice(b"true"),
        Value::Bool(false) => out.extend_from_slice(b"false"),
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                if u > MAX_INT {
                    return Err(Error::Canon("integer above 2^53".into()));
                }
                out.extend_from_slice(u.to_string().as_bytes());
            } else if let Some(i) = n.as_i64() {
                if i.unsigned_abs() > MAX_INT {
                    return Err(Error::Canon("integer below -2^53".into()));
                }
                out.extend_from_slice(i.to_string().as_bytes());
            } else {
                return Err(Error::Canon("floats are not allowed".into()));
            }
        }
        Value::String(s) => write_string(s, out),
        Value::Array(a) => {
            out.push(b'[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_value(x, out)?;
            }
            out.push(b']');
        }
        Value::Object(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push(b'{');
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_string(k, out);
                out.push(b':');
                write_value(&m[k.as_str()], out)?;
            }
            out.push(b'}');
        }
    }
    Ok(())
}

fn write_string(s: &str, out: &mut Vec<u8>) {
    out.push(b'"');
    for c in s.chars() {
        match c {
            '"' => out.extend_from_slice(b"\\\""),
            '\\' => out.extend_from_slice(b"\\\\"),
            '\u{08}' => out.extend_from_slice(b"\\b"),
            '\u{0c}' => out.extend_from_slice(b"\\f"),
            '\n' => out.extend_from_slice(b"\\n"),
            '\r' => out.extend_from_slice(b"\\r"),
            '\t' => out.extend_from_slice(b"\\t"),
            c if (c as u32) < 0x20 => out.extend_from_slice(format!("\\u{:04x}", c as u32).as_bytes()),
            c => {
                let mut b = [0u8; 4];
                out.extend_from_slice(c.encode_utf8(&mut b).as_bytes());
            }
        }
    }
    out.push(b'"');
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn c(v: Value) -> String {
        String::from_utf8(to_vec(&v).unwrap()).unwrap()
    }

    #[test]
    fn key_order_and_whitespace() {
        assert_eq!(c(json!({"b": 1, "a": [true, false, null], "c": {}})), r#"{"a":[true,false,null],"b":1,"c":{}}"#);
    }

    #[test]
    fn nested_objects_sorted() {
        let v: Value = serde_json::from_str(r#"{ "z": { "y": 1, "x": [ { "b": 2, "a": 1 } ] }, "a": "" }"#).unwrap();
        assert_eq!(c(v), r#"{"a":"","z":{"x":[{"a":1,"b":2}],"y":1}}"#);
    }

    #[test]
    fn utf16_key_order() {
        // RFC 8785 section 3.2.3 sorting example (keys only; the vector's float values are outside our subset).
        let v: Value = serde_json::from_str(
            r#"{"\u20ac":1,"\r":2,"\ufb33":3,"1":4,"\ud83d\ude00":5,"\u0080":6,"\u00f6":7}"#,
        )
        .unwrap();
        // Expected order: \r, 1, \u0080, \u00f6, \u20ac, \ud83d\ude00 (U+1F600 = D83D DE00), \ufb33
        assert_eq!(c(v), "{\"\\r\":2,\"1\":4,\"\u{80}\":6,\"\u{f6}\":7,\"\u{20ac}\":1,\"\u{1f600}\":5,\"\u{fb33}\":3}");
    }

    #[test]
    fn string_escapes() {
        let v = json!("\u{0}\u{1}\u{8}\t\n\u{b}\u{c}\r\u{1f}\"\\/é€😀\u{2028}\u{7f}");
        assert_eq!(c(v), "\"\\u0000\\u0001\\b\\t\\n\\u000b\\f\\r\\u001f\\\"\\\\/é€😀\u{2028}\u{7f}\"");
    }

    #[test]
    fn integers() {
        assert_eq!(c(json!([0, -1, 9007199254740992u64, -9007199254740992i64])), "[0,-1,9007199254740992,-9007199254740992]");
        assert!(to_vec(&json!(9007199254740993u64)).is_err());
        assert!(to_vec(&json!(-9007199254740993i64)).is_err());
    }

    #[test]
    fn floats_rejected() {
        assert!(to_vec(&json!(1.5)).is_err());
        let v: Value = serde_json::from_str("1.0").unwrap();
        assert!(to_vec(&v).is_err());
        assert!(to_vec(&json!({"a": [1, {"b": 0.1}]})).is_err());
    }

    #[test]
    fn parse_reserialize_is_stable() {
        let s = r#"{"v":1,"op":"add","by":"abc","prev":["x","y"],"device":{"name":"Living room PC","kind":"desktop"}}"#;
        let v: Value = serde_json::from_str(s).unwrap();
        let once = to_vec(&v).unwrap();
        let again = to_vec(&serde_json::from_slice::<Value>(&once).unwrap()).unwrap();
        assert_eq!(once, again);
    }
}
