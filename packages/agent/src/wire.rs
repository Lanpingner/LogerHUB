//! The wire format, restated from `packages/shared/src/protocol.ts`, which owns it.
//!
//! `tests/ts_agreement.rs` reads that file and fails when these drift, the same way the
//! Python client is held to it.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub const LEVELS: [&str; 5] = ["debug", "info", "warn", "error", "fatal"];

/// The closed set of entry kinds. The gateway drops any other kind an entry claims.
pub const KINDS: [&str; 5] = ["request", "mcp", "ws", "proxy", "ban"];

/// What the gateway advertises in its `hello` frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hello {
    pub max_entries_per_batch: usize,
    pub max_batch_bytes: usize,
    pub ack_window: usize,
}

impl Hello {
    pub const DEFAULT: Hello = Hello { max_entries_per_batch: 500, max_batch_bytes: 1_048_576, ack_window: 8 };
}

/// One log entry, exactly as it is sent in a batch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    /// RFC 3339, UTC.
    pub ts: String,
    pub level: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub msg: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub dims: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "serde_json::Value::is_null")]
    pub meta: serde_json::Value,
}

/// One line of a spool file.
///
/// `service` and `env` travel beside the entry rather than inside it because on the wire
/// they belong to the connection, not to the entry: the gateway pins a connection to one
/// service and env, and `ship` opens one connection per pair it finds in the spool.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SpoolLine {
    pub service: String,
    pub env: String,
    pub entry: Entry,
}
