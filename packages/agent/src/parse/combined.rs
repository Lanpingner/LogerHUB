//! The `combined` access-log format, which nginx and Apache both default to:
//!
//! `ip ident user [time] "request" status bytes "referer" "user agent"`

use std::sync::LazyLock;

use regex::Regex;
use time::OffsetDateTime;
use time::macros::format_description;

use super::{ProxyLine, present, rfc3339};

/// Quoted fields allow escaped characters: Apache writes `\"` inside a user agent, nginx
/// writes `\x22`. Referer and user agent are optional so `common` lines parse too.
static LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"^(\S+) \S+ \S+ \[([^\]]+)\] "((?:[^"\\]|\\.)*)" (\d{3}) (\d+|-)(?: "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)")?"#,
    )
    .expect("combined regex")
});

pub(crate) fn parse(line: &str) -> Option<ProxyLine> {
    let c = LINE.captures(line)?;
    let (method, target) = split_request(&unescape(&c[3]));
    Some(ProxyLine {
        ts: parse_time(&c[2]),
        ip: present(&c[1]),
        method,
        target,
        status: c[4].parse().ok()?,
        bytes: c[5].parse().ok(),
        referer: c.get(6).and_then(|m| present(&unescape(m.as_str()))),
        ua: c.get(7).and_then(|m| present(&unescape(m.as_str()))),
        ..ProxyLine::default()
    })
}

/// `METHOD target PROTOCOL`, where the target may itself contain spaces. Anything else —
/// `-`, or the bytes of a TLS handshake sent to a plain port — has neither.
fn split_request(request: &str) -> (Option<String>, Option<String>) {
    let Some((method, rest)) = request.split_once(' ') else { return (None, None) };
    if method.is_empty() || !method.bytes().all(|b| b.is_ascii_uppercase()) {
        return (None, None);
    }
    let target = match rest.rsplit_once(' ') {
        Some((t, proto)) if proto.starts_with("HTTP/") => t,
        _ => rest,
    };
    (Some(method.to_string()), present(target))
}

/// Undoes the access log's escaping: Apache's `\"` and `\\`, and nginx's `\xHH`, which
/// it uses for `"` and every byte outside printable ASCII. Decoded before the target is
/// split and redacted, or a query nginx escaped would reach redaction still disguised.
fn unescape(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() {
            match b[i + 1] {
                q @ (b'"' | b'\\') => {
                    out.push(q);
                    i += 2;
                    continue;
                }
                b'x' if i + 4 <= b.len() => {
                    if let Ok(byte) = u8::from_str_radix(std::str::from_utf8(&b[i + 2..i + 4]).unwrap_or("zz"), 16) {
                        out.push(byte);
                        i += 4;
                        continue;
                    }
                }
                _ => {}
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_time(s: &str) -> Option<String> {
    let fmt = format_description!(
        "[day]/[month repr:short]/[year]:[hour]:[minute]:[second] [offset_hour sign:mandatory][offset_minute]"
    );
    OffsetDateTime::parse(s, fmt).ok().and_then(rfc3339)
}
