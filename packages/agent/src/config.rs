//! The two config files: `sink.toml` (sources, spool, state) and `ship.toml` (gateway).

use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::parse::{Format, SourceKind};

pub const DEFAULT_SINK_CONFIG: &str = "/etc/logerhub-agent/sink.toml";
pub const DEFAULT_SYSLOG_SOCKET: &str = "/run/logerhub-agent/syslog.sock";

#[derive(Debug, Clone, PartialEq)]
pub struct SinkConfig {
    pub spool: PathBuf,
    pub state: PathBuf,
    pub env: String,
    pub sources: Vec<Source>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Source {
    pub name: String,
    pub kind: SourceKind,
    pub input: Input,
    pub service: String,
    pub format: Format,
    pub attempts: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Input {
    Syslog { socket: PathBuf },
    File { path: PathBuf },
    /// Fed by `logerhub-agent pipe --source <name>`, which Apache starts.
    Pipe,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawSink {
    spool: PathBuf,
    state: PathBuf,
    env: String,
    #[serde(default)]
    source: Vec<RawSource>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawSource {
    name: String,
    kind: String,
    input: String,
    service: String,
    socket: Option<PathBuf>,
    path: Option<PathBuf>,
    format: Option<String>,
    attempts: Option<bool>,
}

impl SinkConfig {
    pub fn load(path: &Path) -> Result<SinkConfig, String> {
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        Self::parse(&text).map_err(|e| format!("{}: {e}", path.display()))
    }

    pub fn parse(text: &str) -> Result<SinkConfig, String> {
        let raw: RawSink = toml::from_str(text).map_err(|e| e.to_string())?;
        let mut sources: Vec<Source> = Vec::new();
        for r in raw.source {
            let name = r.name.clone();
            let bad = |why: String| format!("source \"{name}\": {why}");
            if sources.iter().any(|s| s.name == r.name) {
                return Err(bad("two sources have this name".into()));
            }
            if r.service.trim().is_empty() {
                return Err(bad("service is empty".into()));
            }
            let kind = match r.kind.as_str() {
                "nginx" => SourceKind::Nginx,
                "apache" => SourceKind::Apache,
                "fail2ban" => SourceKind::Fail2ban,
                other => return Err(bad(format!("unknown kind \"{other}\" (nginx, apache or fail2ban)"))),
            };
            let input = match r.input.as_str() {
                "syslog" => Input::Syslog { socket: r.socket.unwrap_or_else(|| DEFAULT_SYSLOG_SOCKET.into()) },
                "file" => Input::File { path: r.path.ok_or_else(|| bad("input \"file\" needs a path".into()))? },
                "pipe" => Input::Pipe,
                other => return Err(bad(format!("unknown input \"{other}\" (syslog, file or pipe)"))),
            };
            if kind == SourceKind::Fail2ban && !matches!(input, Input::File { .. }) {
                return Err(bad("fail2ban is read from its log file: input = \"file\"; bans come from the fail2ban action".into()));
            }
            let format = match r.format.as_deref() {
                None | Some("combined") => Format::Combined,
                Some("json") => Format::Json,
                Some(other) => return Err(bad(format!("unknown format \"{other}\" (combined or json)"))),
            };
            sources.push(Source { name: r.name, kind, input, service: r.service, format, attempts: r.attempts.unwrap_or(false) });
        }
        Ok(SinkConfig { spool: raw.spool, state: raw.state, env: raw.env, sources })
    }

    pub fn source(&self, name: &str) -> Option<&Source> {
        self.sources.iter().find(|s| s.name == name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "spool = \"/s\"\nstate = \"/st.json\"\nenv = \"prod\"\n";

    fn with(source: &str) -> Result<SinkConfig, String> {
        SinkConfig::parse(&format!("{BASE}[[source]]\n{source}"))
    }

    #[test]
    fn reads_every_input_with_its_defaults() {
        let cfg = SinkConfig::parse(&format!(
            "{BASE}
[[source]]
name = \"nginx\"
kind = \"nginx\"
input = \"syslog\"
service = \"edge-nginx\"
format = \"json\"

[[source]]
name = \"apache\"
kind = \"apache\"
input = \"pipe\"
service = \"edge-apache\"

[[source]]
name = \"f2b\"
kind = \"fail2ban\"
input = \"file\"
path = \"/var/log/fail2ban.log\"
service = \"fail2ban\"
attempts = true
"
        ))
        .unwrap();
        assert_eq!(cfg.env, "prod");
        assert_eq!(cfg.sources[0].input, Input::Syslog { socket: DEFAULT_SYSLOG_SOCKET.into() });
        assert_eq!(cfg.sources[0].format, Format::Json);
        assert_eq!(cfg.sources[1].input, Input::Pipe);
        assert_eq!(cfg.sources[1].format, Format::Combined, "combined is the default");
        assert!(!cfg.sources[1].attempts);
        assert_eq!(cfg.sources[2].input, Input::File { path: "/var/log/fail2ban.log".into() });
        assert!(cfg.sources[2].attempts);
        assert_eq!(cfg.source("apache").unwrap().service, "edge-apache");
    }

    #[test]
    fn an_unknown_kind_names_the_source() {
        let e = with("name = \"edge\"\nkind = \"caddy\"\ninput = \"pipe\"\nservice = \"s\"\n").unwrap_err();
        assert!(e.contains("\"edge\"") && e.contains("caddy"), "{e}");
    }

    #[test]
    fn a_file_input_needs_a_path() {
        let e = with("name = \"n\"\nkind = \"nginx\"\ninput = \"file\"\nservice = \"s\"\n").unwrap_err();
        assert!(e.contains("\"n\"") && e.contains("path"), "{e}");
    }

    #[test]
    fn fail2ban_is_read_from_its_log_file_only() {
        let e = with("name = \"f\"\nkind = \"fail2ban\"\ninput = \"syslog\"\nservice = \"s\"\n").unwrap_err();
        assert!(e.contains("\"f\""), "{e}");
    }

    #[test]
    fn a_misspelt_field_is_an_error_not_ignored() {
        assert!(with("name = \"n\"\nkind = \"nginx\"\ninput = \"pipe\"\nservice = \"s\"\nformt = \"json\"\n").is_err());
    }

    #[test]
    fn two_sources_cannot_share_a_name() {
        let one = "name = \"n\"\nkind = \"nginx\"\ninput = \"pipe\"\nservice = \"s\"\n";
        assert!(SinkConfig::parse(&format!("{BASE}[[source]]\n{one}[[source]]\n{one}")).unwrap_err().contains("\"n\""));
    }
}

/// `ship.toml`. The only file holding the API key; `0600`, owned by `logerhub-ship`.
#[derive(Debug, Clone, PartialEq)]
pub struct ShipConfig {
    pub url: String,
    pub api_key: String,
    pub spool: PathBuf,
    /// Stamped on every entry as `dims.instance`. The host's name unless set.
    pub instance: String,
    pub max_bytes: u64,
    pub max_age: std::time::Duration,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawShip {
    url: String,
    api_key: Option<String>,
    spool: PathBuf,
    instance: Option<String>,
    max_bytes: Option<u64>,
    max_age_days: Option<u64>,
}

pub const DEFAULT_SHIP_CONFIG: &str = "/etc/logerhub-agent/ship.toml";

impl ShipConfig {
    pub fn load(path: &Path) -> Result<ShipConfig, String> {
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        Self::parse(&text, std::env::var("LOGERHUB_API_KEY").ok()).map_err(|e| format!("{}: {e}", path.display()))
    }

    /// `env_key` is `LOGERHUB_API_KEY`, which beats the file.
    pub fn parse(text: &str, env_key: Option<String>) -> Result<ShipConfig, String> {
        // Never the error's Display: it quotes the offending line, and in this file that
        // line can be the API key.
        let raw: RawShip = toml::from_str(text).map_err(|e| {
            let line = e.span().map(|sp| text[..sp.start.min(text.len())].matches('\n').count() + 1);
            match line {
                Some(n) => format!("{} (line {n})", e.message()),
                None => e.message().to_string(),
            }
        })?;
        if !(raw.url.starts_with("ws://") || raw.url.starts_with("wss://")) {
            return Err(format!("url must start with ws:// or wss://, not \"{}\"", raw.url));
        }
        let api_key = env_key.filter(|k| !k.is_empty()).or(raw.api_key).ok_or("no api_key, and LOGERHUB_API_KEY is not set")?;
        let instance = raw.instance.filter(|i| !i.is_empty()).unwrap_or_else(hostname);
        Ok(ShipConfig {
            url: raw.url,
            api_key,
            spool: raw.spool,
            instance,
            max_bytes: raw.max_bytes.unwrap_or(256 * 1024 * 1024),
            max_age: std::time::Duration::from_secs(raw.max_age_days.unwrap_or(7) * 86_400),
        })
    }
}

fn hostname() -> String {
    std::fs::read_to_string("/proc/sys/kernel/hostname").map(|h| h.trim().to_string()).ok().filter(|h| !h.is_empty()).unwrap_or_else(|| "unknown".into())
}

#[cfg(test)]
mod ship_tests {
    use super::*;

    #[test]
    fn the_environment_key_beats_the_file() {
        let text = "url = \"wss://h/v1/stream\"\napi_key = \"lgb_file\"\nspool = \"/s\"\ninstance = \"web-01\"\n";
        assert_eq!(ShipConfig::parse(text, Some("lgb_env".into())).unwrap().api_key, "lgb_env");
        let c = ShipConfig::parse(text, None).unwrap();
        assert_eq!((c.api_key.as_str(), c.instance.as_str(), c.max_bytes), ("lgb_file", "web-01", 268_435_456));
        assert_eq!(c.max_age, std::time::Duration::from_secs(7 * 86_400));
    }

    #[test]
    fn needs_a_key_and_a_websocket_url() {
        assert!(ShipConfig::parse("url = \"wss://h\"\nspool = \"/s\"\n", None).unwrap_err().contains("api_key"));
        assert!(ShipConfig::parse("url = \"https://h\"\napi_key = \"k\"\nspool = \"/s\"\n", None).is_err());
    }

    #[test]
    fn a_syntax_error_never_echoes_the_key() {
        let e = ShipConfig::parse("url = \"wss://h\"\napi_key = \"lgb_s3cret\" oops\nspool = \"/s\"\n", None).unwrap_err();
        assert!(!e.contains("s3cret"), "{e}");
        assert!(e.contains("line 2"), "{e}");
    }

    #[test]
    fn the_instance_defaults_to_the_hostname() {
        let c = ShipConfig::parse("url = \"ws://h\"\napi_key = \"k\"\nspool = \"/s\"\n", None).unwrap();
        assert!(!c.instance.is_empty() && c.instance != "unknown");
    }
}
