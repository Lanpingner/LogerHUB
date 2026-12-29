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

fn unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' => match chars.next() {
                Some(next @ ('"' | '\\')) => out.push(next),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            },
            _ => out.push(ch),
        }
    }
    out
}

fn parse_time(s: &str) -> Option<String> {
    let fmt = format_description!(
        "[day]/[month repr:short]/[year]:[hour]:[minute]:[second] [offset_hour sign:mandatory][offset_minute]"
    );
    OffsetDateTime::parse(s, fmt).ok().map(rfc3339)
}
