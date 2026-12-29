//! The LogerHUB edge agent.
//!
//! One binary, run as two long-lived processes per host and two short-lived helpers:
//!
//! - `sink` receives proxy and fail2ban lines (syslog socket, tailed files), parses and
//!   redacts them, and writes them into the spool. It has no network and no API key.
//! - `ship` drains the spool to the gateway. It is the only process with either.
//! - `pipe` is an Apache `CustomLog` target and `ban` a fail2ban action; both write the
//!   spool directly, so they work while `sink` is down.
//!
//! The spool directory is the whole interface between the writers and `ship`.

pub mod ban;
pub mod config;
pub mod parse;
pub mod redact;
pub mod ship;
pub mod sink;
pub mod spool;
pub mod state;
pub mod tail;
pub mod transport;
pub mod wire;
