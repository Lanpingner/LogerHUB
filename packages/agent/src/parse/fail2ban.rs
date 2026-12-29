//! fail2ban: its log for `Found` attempts, and the one shape every ban event takes.

use std::net::IpAddr;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::json;
use time::PrimitiveDateTime;
use time::macros::format_description;

use super::{ParseCtx, rfc3339};
use crate::wire::Entry;

static FOUND: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)(?:,\d+)? fail2ban\.\S+\s+\[\d+\]:\s+\w+\s+\[([^\]]+)\]\s+Found\s+(\S+)")
        .expect("fail2ban regex")
});

/// Only `Found`, and only with attempts on. Ban and Unban come from the fail2ban action,
/// which knows the jail and address exactly; the rest of the log is fail2ban's own chatter.
pub(crate) fn parse(line: &str, ctx: &ParseCtx) -> Option<Entry> {
    if !ctx.attempts {
        return None;
    }
    let c = FOUND.captures(line)?;
    let ip: IpAddr = c[3].parse().ok()?;
    let local = PrimitiveDateTime::parse(&c[1], format_description!("[year]-[month]-[day] [hour]:[minute]:[second]")).ok()?;
    let ts = rfc3339(local.assume_offset(ctx.local_offset)).unwrap_or_else(super::now);
    Some(event("found", &c[2], &ip.to_string(), false, ts))
}

/// A ban, unban or attempt, as an entry. Shared with the `ban` subcommand so every ban
/// event has one shape whichever way it arrived.
pub fn event(action: &str, jail: &str, ip: &str, restored: bool, ts: String) -> Entry {
    let level = if action == "ban" { "warn" } else { "info" };
    let verb = match action {
        "ban" => "Ban",
        "unban" => "Unban",
        _ => "Found",
    };
    Entry {
        ts,
        level: level.into(),
        kind: Some("ban".into()),
        msg: format!("{verb} {ip} [{jail}]"),
        dims: Default::default(),
        meta: json!({ "ban": { "action": action, "jail": jail, "ip": ip, "restored": restored } }),
    }
}
