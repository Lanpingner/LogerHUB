//! Turning one source line into one wire entry.
//!
//! Every function here is total over its input: a line from a log file is untrusted text,
//! and a parser that panics on one takes a whole source down with it. A proxy line that
//! does not parse becomes a plain entry carrying the raw text, never nothing, so a format
//! mismatch shows up as wrong-looking lines instead of silence.

mod combined;
pub mod fail2ban;
mod nginx_json;
mod syslog;

use serde_json::{Map, Value};
use time::{OffsetDateTime, UtcOffset};

use crate::wire::Entry;

pub use syslog::strip_syslog;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceKind {
    Nginx,
    Apache,
    Fail2ban,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Format {
    #[default]
    Combined,
    Json,
}

#[derive(Debug, Clone)]
pub struct ParseCtx {
    /// The host's offset from UTC, read once at startup before any thread exists: fail2ban
    /// writes local time without saying which zone.
    pub local_offset: UtcOffset,
    /// Ship fail2ban's `Found` lines, one per matched attempt.
    pub attempts: bool,
}

impl Default for ParseCtx {
    fn default() -> Self {
        ParseCtx { local_offset: UtcOffset::UTC, attempts: false }
    }
}

/// `None` only for a fail2ban line not worth shipping; a proxy line always yields an entry.
pub fn parse_line(kind: SourceKind, format: Format, line: &str, ctx: &ParseCtx) -> Option<Entry> {
    match kind {
        SourceKind::Fail2ban => fail2ban::parse(line, ctx),
        SourceKind::Nginx | SourceKind::Apache => {
            let server = if kind == SourceKind::Nginx { "nginx" } else { "apache" };
            let parsed = match format {
                Format::Combined => combined::parse(line),
                Format::Json => nginx_json::parse(line),
            };
            Some(parsed.map(|p| p.into_entry(server)).unwrap_or_else(|| plain(&crate::redact::scrub_text(line))))
        }
    }
}

/// A line that did not parse, shipped as given. Proxy lines are scrubbed before they get
/// here; see `parse_line`.
pub fn plain(line: &str) -> Entry {
    Entry { ts: now(), level: "info".into(), kind: None, msg: line.to_string(), dims: Default::default(), meta: Value::Null }
}

pub fn now() -> String {
    rfc3339(OffsetDateTime::now_utc()).unwrap_or_else(|| "1970-01-01T00:00:00Z".into())
}

/// RFC 3339 in UTC, or `None` when the instant has no UTC form `time` can hold — year 9999
/// at a negative offset is year 10000 in UTC, and `to_offset` panics on it.
pub(crate) fn rfc3339(t: OffsetDateTime) -> Option<String> {
    t.checked_to_offset(UtcOffset::UTC)?.format(&time::format_description::well_known::Rfc3339).ok()
}

/// What a proxy line says, whichever format it came in.
#[derive(Debug, Default)]
pub(crate) struct ProxyLine {
    pub ts: Option<String>,
    pub ip: Option<String>,
    pub method: Option<String>,
    /// The request target, query included; split and redacted in `into_entry`.
    pub target: Option<String>,
    pub status: u16,
    pub bytes: Option<u64>,
    pub referer: Option<String>,
    pub ua: Option<String>,
    pub duration_ms: Option<u64>,
    pub upstream: Option<String>,
    pub upstream_ms: Option<u64>,
    pub host: Option<String>,
}

impl ProxyLine {
    fn into_entry(self, server: &str) -> Entry {
        let level = match self.status {
            500.. => "error",
            400..=499 => "warn",
            _ => "info",
        };
        // An absolute-form target (`GET http://u:p@host/x`, which Apache logs as sent) can
        // carry credentials before any query does.
        let target = self.target.as_deref().map(crate::redact::strip_userinfo_text);
        let (path, query) = match target.as_deref() {
            Some(t) => match t.split_once('?') {
                Some((p, q)) => (Some(p.to_string()), Some(crate::redact::redact_query(q))),
                None => (Some(t.to_string()), None),
            },
            None => (None, None),
        };
        let msg = format!(
            "{} {} {}",
            self.method.as_deref().unwrap_or("-"),
            path.as_deref().unwrap_or("-"),
            self.status
        );
        let mut p = Map::new();
        let mut put = |k: &str, v: Option<Value>| {
            if let Some(v) = v {
                p.insert(k.to_string(), v);
            }
        };
        put("server", Some(server.into()));
        put("method", self.method.map(Value::from));
        put("path", path.map(Value::from));
        put("status", Some(self.status.into()));
        put("bytes", self.bytes.map(Value::from));
        put("duration_ms", self.duration_ms.map(Value::from));
        put("upstream", self.upstream.map(Value::from));
        put("upstream_ms", self.upstream_ms.map(Value::from));
        put("host", self.host.map(Value::from));
        put("ip", self.ip.map(Value::from));
        put("ua", self.ua.map(Value::from));
        put("referer", self.referer.map(|r| Value::from(crate::redact::scrub_url_strict(&r))));
        put("query", query.filter(|q| !q.is_empty()).map(Value::Object));
        let mut meta = Map::new();
        meta.insert("proxy".into(), Value::Object(p));
        Entry {
            ts: self.ts.unwrap_or_else(now),
            level: level.into(),
            kind: Some("proxy".into()),
            msg,
            dims: Default::default(),
            meta: Value::Object(meta),
        }
    }
}

/// `-` and the empty string both mean "no value" in an access log.
pub(crate) fn present(s: &str) -> Option<String> {
    if s.is_empty() || s == "-" { None } else { Some(s.to_string()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn proxy(e: &Entry) -> &Value {
        &e.meta["proxy"]
    }

    const COMBINED: &str = r#"203.0.113.7 - - [29/Dec/2026:10:01:02 +0100] "GET /api/x?token=s3cret&page=2 HTTP/1.1" 502 157 "https://ref.io/p?sid=9" "curl/8.0""#;

    #[test]
    fn a_combined_line_becomes_a_redacted_proxy_entry() {
        let e = parse_line(SourceKind::Nginx, Format::Combined, COMBINED, &ParseCtx::default()).unwrap();
        assert_eq!(e.kind.as_deref(), Some("proxy"));
        assert_eq!(e.level, "error");
        assert_eq!(e.ts, "2026-12-29T09:01:02Z");
        assert_eq!(e.msg, "GET /api/x 502");
        let p = proxy(&e);
        assert_eq!(p["server"], "nginx");
        assert_eq!(p["ip"], "203.0.113.7");
        assert_eq!(p["method"], "GET");
        assert_eq!(p["path"], "/api/x");
        assert_eq!(p["status"], 502);
        assert_eq!(p["bytes"], 157);
        assert_eq!(p["query"], json!({ "token": "[redacted]", "page": "2" }));
        assert_eq!(p["referer"], "https://ref.io/p");
        assert_eq!(p["ua"], "curl/8.0");
        assert!(p.get("duration_ms").is_none(), "combined has no request time");
        assert!(!serde_json::to_string(&e).unwrap().contains("s3cret"));
    }

    #[test]
    fn apache_is_the_same_format_under_its_own_name() {
        let e = parse_line(SourceKind::Apache, Format::Combined, COMBINED, &ParseCtx::default()).unwrap();
        assert_eq!(proxy(&e)["server"], "apache");
    }

    #[test]
    fn levels_follow_the_status() {
        let line = |s: u16| COMBINED.replace("\" 502 ", &format!("\" {s} "));
        let level = |s| parse_line(SourceKind::Nginx, Format::Combined, &line(s), &ParseCtx::default()).unwrap().level;
        assert_eq!(level(200), "info");
        assert_eq!(level(301), "info");
        assert_eq!(level(404), "warn");
        assert_eq!(level(503), "error");
    }

    #[test]
    fn a_dash_for_bytes_referer_and_agent_means_absent() {
        let line = r#"10.0.0.1 - - [29/Dec/2026:10:01:02 +0000] "HEAD / HTTP/1.1" 304 - "-" "-""#;
        let e = parse_line(SourceKind::Nginx, Format::Combined, line, &ParseCtx::default()).unwrap();
        let p = proxy(&e);
        assert!(p.get("bytes").is_none());
        assert!(p.get("referer").is_none());
        assert!(p.get("ua").is_none());
        assert!(p.get("query").is_none());
    }

    #[test]
    fn a_path_with_a_space_and_an_escaped_quote_still_parses() {
        let line = r#"198.51.100.4 - - [29/Dec/2026:10:01:02 +0000] "GET /a b HTTP/1.1" 404 9 "-" "Mozilla \"evil\" 5.0""#;
        let e = parse_line(SourceKind::Apache, Format::Combined, line, &ParseCtx::default()).unwrap();
        let p = proxy(&e);
        assert_eq!(p["status"], 404);
        assert_eq!(p["ip"], "198.51.100.4");
        assert_eq!(p["path"], "/a b");
        assert_eq!(p["ua"], "Mozilla \"evil\" 5.0");
    }

    #[test]
    fn a_request_that_is_not_http_keeps_ip_and_status() {
        // What a TLS handshake sent to a plain-http port looks like in nginx's log.
        let line = r#"192.0.2.9 - - [29/Dec/2026:10:01:02 +0000] "\x16\x03\x01\x00\xF1\x01" 400 157 "-" "-""#;
        let e = parse_line(SourceKind::Nginx, Format::Combined, line, &ParseCtx::default()).unwrap();
        assert_eq!(e.kind.as_deref(), Some("proxy"));
        assert_eq!(proxy(&e)["status"], 400);
        assert_eq!(proxy(&e)["ip"], "192.0.2.9");
    }

    #[test]
    fn garbage_becomes_a_plain_line_not_nothing() {
        for format in [Format::Combined, Format::Json] {
            let e = parse_line(SourceKind::Nginx, format, "garbage", &ParseCtx::default()).unwrap();
            assert_eq!(e.kind, None);
            assert_eq!(e.msg, "garbage");
            assert_eq!(e.level, "info");
        }
    }

    #[test]
    fn the_json_format_adds_duration_and_upstream() {
        let line = r#"{"ts":"2026-12-29T10:01:02+01:00","ip":"203.0.113.7","method":"POST","uri":"/login?next=/home","status":200,"bytes":512,"rt":0.012,"up":"10.0.0.2:8080","urt":"0.010, 0.002","host":"shop.example","ref":"","ua":"curl/8.0"}"#;
        let e = parse_line(SourceKind::Nginx, Format::Json, line, &ParseCtx::default()).unwrap();
        assert_eq!(e.ts, "2026-12-29T09:01:02Z");
        assert_eq!(e.msg, "POST /login 200");
        let p = proxy(&e);
        assert_eq!(p["duration_ms"], 12);
        assert_eq!(p["upstream_ms"], 12);
        assert_eq!(p["upstream"], "10.0.0.2:8080");
        assert_eq!(p["host"], "shop.example");
        assert_eq!(p["query"], json!({ "next": "/home" }));
        assert!(p.get("referer").is_none());
    }

    #[test]
    fn the_json_format_without_an_upstream() {
        let line = r#"{"ts":"2026-12-29T10:01:02+00:00","ip":"203.0.113.7","method":"GET","uri":"/","status":404,"bytes":0,"rt":0.000,"up":"","urt":"","host":"x","ref":"","ua":""}"#;
        let e = parse_line(SourceKind::Nginx, Format::Json, line, &ParseCtx::default()).unwrap();
        let p = proxy(&e);
        assert!(p.get("upstream").is_none());
        assert!(p.get("upstream_ms").is_none());
        assert_eq!(p["duration_ms"], 0);
    }

    const FOUND: &str = "2026-12-29 10:01:02,123 fail2ban.filter         [812]: INFO    [sshd] Found 198.51.100.4 - 2026-12-29 10:01:02";
    const BAN: &str = "2026-12-29 10:01:05,456 fail2ban.actions        [812]: NOTICE  [sshd] Ban 198.51.100.4";

    #[test]
    fn a_found_line_is_shipped_only_with_attempts_on() {
        let on = ParseCtx { local_offset: UtcOffset::from_hms(1, 0, 0).unwrap(), attempts: true };
        let e = parse_line(SourceKind::Fail2ban, Format::Combined, FOUND, &on).unwrap();
        assert_eq!(e.kind.as_deref(), Some("ban"));
        assert_eq!(e.level, "info");
        assert_eq!(e.ts, "2026-12-29T09:01:02Z");
        assert_eq!(e.msg, "Found 198.51.100.4 [sshd]");
        assert_eq!(e.meta["ban"], json!({ "action": "found", "jail": "sshd", "ip": "198.51.100.4", "restored": false }));
        assert!(parse_line(SourceKind::Fail2ban, Format::Combined, FOUND, &ParseCtx::default()).is_none());
    }

    #[test]
    fn ban_lines_in_the_log_are_left_to_the_action() {
        let on = ParseCtx { attempts: true, ..ParseCtx::default() };
        assert!(parse_line(SourceKind::Fail2ban, Format::Combined, BAN, &on).is_none());
        assert!(parse_line(SourceKind::Fail2ban, Format::Combined, "garbage", &on).is_none());
    }

    #[test]
    fn a_found_line_with_something_that_is_not_an_ip_is_skipped() {
        let on = ParseCtx { attempts: true, ..ParseCtx::default() };
        assert!(parse_line(SourceKind::Fail2ban, Format::Combined, &FOUND.replace("198.51.100.4", "nope"), &on).is_none());
    }

    #[test]
    fn a_line_that_does_not_parse_is_shipped_scrubbed() {
        let line = "half a line GET /login?token=s3cret https://u:pw@x.io/";
        let e = parse_line(SourceKind::Nginx, Format::Combined, line, &ParseCtx::default()).unwrap();
        assert_eq!(e.kind, None);
        assert!(!e.msg.contains("s3cret") && !e.msg.contains("pw@"), "{}", e.msg);
    }

    #[test]
    fn a_referer_that_is_not_http_is_still_cut() {
        let line = COMBINED.replace("https://ref.io/p?sid=9", "android-app://com.x/p?token=s3cret");
        let e = parse_line(SourceKind::Nginx, Format::Combined, &line, &ParseCtx::default()).unwrap();
        assert_eq!(proxy(&e)["referer"], "android-app://com.x/p");
    }

    #[test]
    fn a_time_that_overflows_into_year_10000_does_not_panic() {
        let line = COMBINED.replace("29/Dec/2026:10:01:02 +0100", "31/Dec/9999:23:59:59 -2359");
        let e = parse_line(SourceKind::Nginx, Format::Combined, &line, &ParseCtx::default()).unwrap();
        assert_eq!(e.kind.as_deref(), Some("proxy"));
        assert!(e.ts.starts_with("20"), "falls back to now: {}", e.ts);
    }

    #[test]
    fn nginx_hex_escapes_are_decoded_before_redaction() {
        // nginx writes a `"` inside a request as \x22, which hid this JSON from the walk.
        let line = r#"203.0.113.7 - - [29/Dec/2026:10:01:02 +0000] "GET /s?q={\x22token\x22:\x22s3cret\x22} HTTP/1.1" 200 1 "-" "-""#;
        let e = parse_line(SourceKind::Nginx, Format::Combined, line, &ParseCtx::default()).unwrap();
        assert!(!serde_json::to_string(&e).unwrap().contains("s3cret"));
        assert_eq!(proxy(&e)["query"]["q"]["token"], "[redacted]");
    }

    #[test]
    fn an_absolute_target_loses_its_userinfo() {
        let line = COMBINED.replace("GET /api/x?token=s3cret&page=2", "GET http://u:pw@h.io/x");
        let e = parse_line(SourceKind::Apache, Format::Combined, &line, &ParseCtx::default()).unwrap();
        assert!(!serde_json::to_string(&e).unwrap().contains("pw"), "{}", e.msg);
        assert_eq!(proxy(&e)["path"], "http://h.io/x");
    }

    #[test]
    fn strips_a_syslog_header() {
        assert_eq!(strip_syslog(r#"<190>Dec 29 10:01:02 web-01 nginx: {"ts":1}"#), r#"{"ts":1}"#);
        assert_eq!(strip_syslog("<190>Dec  9 10:01:02 web-01 nginx: a b"), "a b");
        assert_eq!(strip_syslog("no header here"), "no header here");
        assert_eq!(strip_syslog("<13>bare"), "bare");
    }
}
