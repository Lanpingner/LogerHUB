use std::process::ExitCode;

const USAGE: &str = "\
usage:
  logerhub-agent sink  --config <sink.toml> [--from-start]
  logerhub-agent ship  --config <ship.toml>
  logerhub-agent pipe  --source <name> [--config <sink.toml>]
  logerhub-agent ban   --jail <jail> --ip <ip> --action ban|unban [--restored 0|1] [--config <sink.toml>]
  logerhub-agent ban sync [--config <sink.toml>]
";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        _ => {
            eprint!("{USAGE}");
            ExitCode::from(2)
        }
    }
}
