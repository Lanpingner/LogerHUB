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
