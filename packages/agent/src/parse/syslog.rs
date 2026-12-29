//! nginx's `access_log syslog:` output: an RFC 3164 header, then the log line.

use std::sync::LazyLock;

use regex::Regex;

static HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^<\d{1,3}>(?:[A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \S+ [^:\s]+: )?").expect("syslog regex")
});

/// The message without its `<pri>Mon dd hh:mm:ss host tag: ` header. A datagram with no
/// header is returned as it is.
pub fn strip_syslog(datagram: &str) -> &str {
    match HEADER.find(datagram) {
        Some(m) => &datagram[m.end()..],
        None => datagram,
    }
}
