//! The JSON access-log format the README documents:
//!
//! ```nginx
//! log_format logerhub escape=json '{"ts":"$time_iso8601","ip":"$remote_addr",'
//!   '"method":"$request_method","uri":"$request_uri","status":$status,'
//!   '"bytes":$body_bytes_sent,"rt":$request_time,"up":"$upstream_addr",'
//!   '"urt":"$upstream_response_time","host":"$host","ref":"$http_referer","ua":"$http_user_agent"}';
//! ```

use serde_json::Value;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

use super::{ProxyLine, present, rfc3339};

pub(crate) fn parse(line: &str) -> Option<ProxyLine> {
    let v: Value = serde_json::from_str(line.trim()).ok()?;
    let s = |k: &str| v.get(k).and_then(Value::as_str).and_then(present);
    let status = v.get("status").and_then(Value::as_u64).and_then(|n| u16::try_from(n).ok())?;
    Some(ProxyLine {
        ts: s("ts").and_then(|t| OffsetDateTime::parse(&t, &Rfc3339).ok()).and_then(rfc3339),
        ip: s("ip"),
        method: s("method"),
        target: s("uri"),
        status,
        bytes: v.get("bytes").and_then(Value::as_u64),
        referer: s("ref"),
        ua: s("ua"),
        duration_ms: v.get("rt").and_then(Value::as_f64).map(seconds_to_ms),
        upstream: s("up"),
        upstream_ms: s("urt").and_then(|u| upstream_ms(&u)),
        host: s("host"),
    })
}

fn seconds_to_ms(s: f64) -> u64 {
    (s * 1000.0).round().max(0.0) as u64
}

/// `$upstream_response_time` lists one time per upstream tried: `0.010, 0.002` after a
/// retry, `:` between internal redirects, `-` for an upstream that never answered. The
/// sum is the time spent upstream.
fn upstream_ms(raw: &str) -> Option<u64> {
    let times: Vec<f64> = raw.split([',', ':']).filter_map(|t| t.trim().parse::<f64>().ok()).collect();
    if times.is_empty() { None } else { Some(seconds_to_ms(times.iter().sum())) }
}
