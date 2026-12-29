//! `logerhub-agent ban`: what fail2ban runs as its action, once per ban and unban.

//!
//! It writes one spool file and exits, so it needs no daemon running: a ban made while
//! `sink` is down is still recorded. fail2ban runs actions as root, which is why `write`
//! refuses to create the spool — a directory root created would lock `sink` out of it.

use std::net::IpAddr;
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;

use crate::parse::{fail2ban, now};
use crate::spool::SpoolWriter;
use crate::wire::SpoolLine;

pub const SERVICE: &str = "fail2ban";

/// One ban or unban, checked the way fail2ban would have produced it. `restored` marks a
/// ban fail2ban re-applied after a restart, or one `ban sync` found already in force.
pub fn ban_entry(jail: &str, ip: &str, action: &str, restored: bool, env: &str) -> Result<SpoolLine, String> {
    if !matches!(action, "ban" | "unban") {
        return Err(format!("--action must be ban or unban, not \"{action}\""));
    }
    if jail.is_empty() || !jail.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b)) {
        return Err(format!("\"{jail}\" is not a jail name"));
    }
    let ip: IpAddr = ip.parse().map_err(|_| format!("\"{ip}\" is not an address"))?;
    Ok(SpoolLine { service: SERVICE.into(), env: env.into(), entry: fail2ban::event(action, jail, &ip.to_string(), restored, now()) })
}

static JAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"'([^']+)'\s*:\s*\[([^\]]*)\]").expect("jail regex"));
static QUOTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"'([^']+)'").expect("quoted regex"));

/// `fail2ban-client banned` prints a Python literal — `[{'sshd': ['1.2.3.4']}, …]` — and
/// this reads that, keeping only entries that are a jail and an address.
pub fn parse_banned(output: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for jail in JAIL.captures_iter(output) {
        for ip in QUOTED.captures_iter(&jail[2]) {
            if let Ok(addr) = ip[1].parse::<IpAddr>() {
                out.push((jail[1].to_string(), addr.to_string()));
            }
        }
    }
    out
}

/// fail2ban fills `<restored>` with 0 or 1. Anything else — a fail2ban too old to know the
/// tag passes `<restored>` through literally — reads as not restored rather than failing the
/// action, because losing the ban would cost more than the flag.
pub fn parse_restored(v: Option<&str>) -> Result<bool, String> {
    Ok(matches!(v, Some("1") | Some("true")))
}

/// Writes the lines as one spool file and returns how many. The spool must exist.
pub fn write(spool: &Path, lines: Vec<SpoolLine>) -> Result<usize, String> {
    if !spool.is_dir() {
        return Err(format!("the spool {} is missing; create it as the README says (mode 2770, group logerhub)", spool.display()));
    }
    let n = lines.len();
    let mut w = SpoolWriter::new(spool).map_err(|e| e.to_string())?;
    for l in lines {
        w.push(l);
    }
    w.flush().map_err(|e| format!("cannot write the spool {}: {e}", spool.display()))?;
    Ok(n)
}

/// `ban sync`: every ban fail2ban holds now, as restored bans. Run once after installing
/// the action, so "currently banned" includes bans made before it existed.
pub fn sync(spool: &Path, env: &str) -> Result<usize, String> {
    let out = std::process::Command::new("fail2ban-client")
        .arg("banned")
        .output()
        .map_err(|e| format!("cannot run fail2ban-client: {e}"))?;
    if !out.status.success() {
        return Err(format!("fail2ban-client banned failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    let lines = parse_banned(&String::from_utf8_lossy(&out.stdout))
        .into_iter()
        .map(|(jail, ip)| ban_entry(&jail, &ip, "ban", true, env))
        .collect::<Result<Vec<_>, _>>()?;
    write(spool, lines)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tail::tests::tempdir;
    use serde_json::json;

    #[test]
    fn reads_what_fail2ban_client_banned_prints() {
        let got = parse_banned("[{'sshd': ['1.2.3.4', '5.6.7.8']}, {'nginx-botsearch': []}, {'recidive': ['2001:db8::1']}]");
        assert_eq!(
            got,
            [("sshd".into(), "1.2.3.4".into()), ("sshd".into(), "5.6.7.8".into()), ("recidive".into(), "2001:db8::1".into())]
        );
        assert!(parse_banned("").is_empty());
        assert!(parse_banned("[{'sshd': ['not-an-ip']}]").is_empty());
    }

    #[test]
    fn a_ban_is_a_warn_entry_with_its_jail_and_address() {
        let l = ban_entry("sshd", "1.2.3.4", "ban", false, "prod").unwrap();
        assert_eq!((l.service.as_str(), l.env.as_str()), ("fail2ban", "prod"));
        assert_eq!(l.entry.kind.as_deref(), Some("ban"));
        assert_eq!(l.entry.level, "warn");
        assert_eq!(l.entry.msg, "Ban 1.2.3.4 [sshd]");
        assert_eq!(l.entry.meta, json!({ "ban": { "action": "ban", "jail": "sshd", "ip": "1.2.3.4", "restored": false } }));
        assert_eq!(ban_entry("sshd", "1.2.3.4", "unban", false, "prod").unwrap().entry.level, "info");
    }

    #[test]
    fn refuses_what_fail2ban_would_never_pass() {
        assert!(ban_entry("sshd", "1.2.3.4", "block", false, "p").is_err());
        assert!(ban_entry("sshd", "1.2.3", "ban", false, "p").is_err());
        assert!(ban_entry("", "1.2.3.4", "ban", false, "p").is_err());
        assert!(ban_entry("ss hd", "1.2.3.4", "ban", false, "p").is_err());
    }

    #[test]
    fn restored_is_fail2bans_zero_or_one() {
        assert_eq!(parse_restored(Some("1")), Ok(true));
        assert_eq!(parse_restored(Some("0")), Ok(false));
        assert_eq!(parse_restored(None), Ok(false));
        // A fail2ban too old to fill the tag passes it through literally. Failing the action
        // over it would lose the ban, which matters more than the flag.
        assert_eq!(parse_restored(Some("<restored>")), Ok(false));
    }

    #[test]
    fn writes_one_spool_file_and_never_creates_the_spool() {
        let dir = tempdir();
        let n = write(&dir, vec![ban_entry("sshd", "1.2.3.4", "ban", true, "prod").unwrap()]).unwrap();
        assert_eq!(n, 1);
        let files = crate::spool::oldest(&dir, 10).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(crate::spool::read(&files[0]).unwrap().lines[0].entry.meta["ban"]["restored"], true);
        // fail2ban runs this as root: a spool it created would belong to root, and sink
        // could never write to it again.
        assert!(write(&dir.join("missing"), vec![]).unwrap_err().contains("missing"));
    }
}
