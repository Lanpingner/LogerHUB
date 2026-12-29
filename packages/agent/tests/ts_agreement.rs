//! The constants this crate restates, read out of the TypeScript that owns them.
//!
//! The same idiom as `packages/python-client/tests/ts_source.py`: a regex reader over flat
//! `as const` literals rather than a TS parser, failing loudly when a declaration no longer
//! looks the way it expects.

use std::collections::BTreeMap;
use std::path::PathBuf;

use logerhub_agent::redact::{DEFAULT_REDACT_KEYS, SECRET_SUBSTRINGS};
use logerhub_agent::wire::{Hello, KINDS, LEVELS};
use regex::Regex;

fn read(relative: &str) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join(relative);
    std::fs::read_to_string(&path).unwrap_or_else(|_| panic!("the TypeScript source moved: {} does not exist", path.display()))
}

/// The literal assigned to `name`, without its outer brackets.
fn body(src: &str, name: &str) -> String {
    let re = Regex::new(&format!(r"\b{}\b[^=]*=\s*([\[{{])", regex::escape(name))).unwrap();
    let m = re.captures(src).unwrap_or_else(|| panic!("{name} is no longer declared the way this reader expects"));
    let open = m.get(1).unwrap();
    let (opener, closer) = if open.as_str() == "[" { ('[', ']') } else { ('{', '}') };
    let mut depth = 0;
    for (i, ch) in src[open.start()..].char_indices() {
        if ch == opener {
            depth += 1;
        } else if ch == closer {
            depth -= 1;
            if depth == 0 {
                return src[open.end()..open.start() + i].to_string();
            }
        }
    }
    panic!("{name}'s literal is not closed")
}

fn strings(src: &str, name: &str) -> Vec<String> {
    Regex::new(r"'([^']*)'").unwrap().captures_iter(&body(src, name)).map(|c| c[1].to_string()).collect()
}

fn numbers(src: &str, name: &str) -> BTreeMap<String, usize> {
    let pair = Regex::new(r"^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(\d[\d_]*)").unwrap();
    body(src, name)
        .lines()
        .map(str::trim)
        .filter(|l| !l.starts_with("//") && !l.starts_with('*'))
        .filter_map(|l| pair.captures(l).map(|c| (c[1].to_string(), c[2].replace('_', "").parse().unwrap())))
        .collect()
}

const PROTOCOL: &str = "shared/src/protocol.ts";
const REDACT: &str = "client/src/redact.ts";

#[test]
fn levels_match_the_typescript_protocol() {
    assert_eq!(LEVELS.to_vec(), strings(&read(PROTOCOL), "LEVELS"));
}

#[test]
fn kinds_match_the_typescript_protocol() {
    // Order included: it is part of the contract the other two clients are held to.
    assert_eq!(KINDS.to_vec(), strings(&read(PROTOCOL), "KINDS"));
}

#[test]
fn hello_defaults_match_the_typescript_protocol() {
    let ts = numbers(&read(PROTOCOL), "HELLO_DEFAULTS");
    let d = Hello::DEFAULT;
    assert_eq!(ts["maxEntriesPerBatch"], d.max_entries_per_batch);
    assert_eq!(ts["maxBatchBytes"], d.max_batch_bytes);
    assert_eq!(ts["ackWindow"], d.ack_window);
    assert_eq!(ts.len(), 3, "HELLO_DEFAULTS gained a field this crate does not know");
}

#[test]
fn the_redaction_key_list_matches_the_typescript_client() {
    assert_eq!(DEFAULT_REDACT_KEYS.to_vec(), strings(&read(REDACT), "DEFAULT_REDACT_KEYS"));
}

#[test]
fn the_secret_substrings_match_the_typescript_client() {
    assert_eq!(SECRET_SUBSTRINGS.to_vec(), strings(&read(REDACT), "SECRET_SUBSTRINGS"));
}
