use std::path::PathBuf;
use std::process::ExitCode;

use logerhub_agent::config::{DEFAULT_SHIP_CONFIG, DEFAULT_SINK_CONFIG, ShipConfig, SinkConfig};
use logerhub_agent::{ban, ship, sink};

const USAGE: &str = "\
usage:
  logerhub-agent sink  --config <sink.toml> [--from-start]
  logerhub-agent ship  --config <ship.toml>
  logerhub-agent pipe  --source <name> [--config <sink.toml>]
  logerhub-agent ban   --jail <jail> --ip <ip> --action ban|unban [--restored 0|1] [--config <sink.toml>]
  logerhub-agent ban sync [--config <sink.toml>]
";

/// `--name value` pairs and bare `--flag`s, by hand: four subcommands do not need a parser.
pub struct Args {
    rest: Vec<String>,
}

impl Args {
    fn value(&self, name: &str) -> Option<String> {
        self.rest.iter().position(|a| a == name).and_then(|i| self.rest.get(i + 1)).cloned()
    }
    fn flag(&self, name: &str) -> bool {
        self.rest.iter().any(|a| a == name)
    }
    fn config(&self) -> PathBuf {
        self.value("--config").unwrap_or_else(|| DEFAULT_SINK_CONFIG.into()).into()
    }
}

fn usage() -> ExitCode {
    eprint!("{USAGE}");
    ExitCode::from(2)
}

fn fail(e: impl std::fmt::Display) -> ExitCode {
    eprintln!("logerhub-agent: {e}");
    ExitCode::from(1)
}

fn main() -> ExitCode {
    let mut all: Vec<String> = std::env::args().skip(1).collect();
    if all.is_empty() {
        return usage();
    }
    let command = all.remove(0);
    let args = Args { rest: all };
    match command.as_str() {
        "sink" => match SinkConfig::load(&args.config()) {
            Ok(cfg) => sink::run_sink(cfg, args.flag("--from-start")).map_or_else(fail, |()| ExitCode::SUCCESS),
            Err(e) => fail(e),
        },
        "pipe" => {
            let Some(source) = args.value("--source") else { return usage() };
            match SinkConfig::load(&args.config()) {
                Ok(cfg) => sink::run_pipe(&cfg, &source, std::io::BufReader::new(std::io::stdin())).map_or_else(fail, |()| ExitCode::SUCCESS),
                Err(e) => fail(e),
            }
        }
        "ship" => {
            let path: PathBuf = args.value("--config").unwrap_or_else(|| DEFAULT_SHIP_CONFIG.into()).into();
            match ShipConfig::load(&path) {
                Ok(cfg) => ship::run_ship(cfg).map_or_else(fail, |()| ExitCode::SUCCESS),
                Err(e) => fail(e),
            }
        }
        "ban" => {
            let cfg = match SinkConfig::load(&args.config()) {
                Ok(c) => c,
                Err(e) => return fail(e),
            };
            if args.rest.first().map(String::as_str) == Some("sync") {
                return match ban::sync(&cfg.spool, &cfg.env) {
                    Ok(n) => {
                        println!("{n} current bans written to the spool");
                        ExitCode::SUCCESS
                    }
                    Err(e) => fail(e),
                };
            }
            let (Some(jail), Some(ip), Some(action)) = (args.value("--jail"), args.value("--ip"), args.value("--action")) else {
                return usage();
            };
            let line = ban::parse_restored(args.value("--restored").as_deref())
                .and_then(|restored| ban::ban_entry(&jail, &ip, &action, restored, &cfg.env));
            match line.and_then(|l| ban::write(&cfg.spool, vec![l])) {
                Ok(_) => ExitCode::SUCCESS,
                Err(e) => fail(e),
            }
        }
        _ => usage(),
    }
}
