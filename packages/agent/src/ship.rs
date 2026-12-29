//! `ship`: drains the spool to the gateway. The only process with the key and the network.

use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::config::ShipConfig;
use crate::spool;
use crate::transport::{CloseError, Connection, Outcome};
use crate::wire::{Entry, Hello};

const STALE_TEMP: Duration = Duration::from_secs(3600);
const MAINTAIN_EVERY: Duration = Duration::from_secs(60);
/// Room for the frame around the entries: `{"t":"batch","id":…,"droppedSinceLast":…}`.
const FRAME_OVERHEAD: usize = 256;

pub enum Step {
    /// Nothing in the spool.
    Idle,
    /// At least one file was sent and deleted.
    Progress,
    /// Something failed; wait this long before the next step.
    Blocked(Duration),
}

type Key = (String, String);

pub struct Shipper {
    pub cfg: ShipConfig,
    /// Backoff after a failure starts here and doubles to `max_backoff`.
    pub base_backoff: Duration,
    pub max_backoff: Duration,
    /// How long a service the gateway refused (4403) is left alone.
    pub refuse_for: Duration,
    conns: HashMap<Key, (Connection, Hello)>,
    /// Entries lost since the last acked batch — pruned, unreadable, refused — reported in
    /// the next batch's `droppedSinceLast`.
    dropped: u64,
    /// Chunks of a file already acked, so a file retried after a failure part-way does not
    /// send them again.
    acked: HashMap<PathBuf, HashSet<String>>,
    counted_skips: HashSet<PathBuf>,
    /// Service/env pairs the gateway refused (4403), and until when to leave them be.
    refused: HashMap<Key, Instant>,
    /// Files that could not be read for a reason that is not their content — permissions,
    /// usually. Kept for the operator to fix, skipped so the rest of the queue moves, and
    /// tried again after the next maintenance pass.
    unreadable: HashSet<PathBuf>,
    /// Files skipped because their service is refused, with that service.
    refused_files: HashMap<PathBuf, Key>,
    /// Files fully acked whose delete failed. Never sent again by this process; the
    /// operator has a permissions problem to fix, and resending would flood the gateway.
    undeletable: HashSet<PathBuf>,
    failures: u32,
    last_maintain: Option<Instant>,
}

impl Shipper {
    pub fn new(cfg: ShipConfig) -> Shipper {
        Shipper {
            cfg,
            base_backoff: Duration::from_secs(1),
            max_backoff: Duration::from_secs(60),
            refuse_for: Duration::from_secs(60),
            conns: HashMap::new(),
            dropped: 0,
            acked: HashMap::new(),
            counted_skips: HashSet::new(),
            refused: HashMap::new(),
            unreadable: HashSet::new(),
            refused_files: HashMap::new(),
            undeletable: HashSet::new(),
            failures: 0,
            last_maintain: None,
        }
    }

    /// Removes stale temp files and prunes past the budget; what was pruned is reported in
    /// the next batch.
    pub fn maintain(&mut self) {
        let _ = spool::remove_stale_temps(&self.cfg.spool, STALE_TEMP);
        match spool::prune(&self.cfg.spool, self.cfg.max_bytes, self.cfg.max_age) {
            Ok(r) if r.files > 0 => {
                eprintln!("logerhub-agent ship: pruned {} spool files ({} lines) past the budget", r.files, r.lines);
                self.dropped += r.lines as u64;
            }
            Ok(_) => {}
            Err(e) => eprintln!("logerhub-agent ship: cannot prune the spool: {e}"),
        }
        self.unreadable.clear();
        self.last_maintain = Some(Instant::now());
    }

    fn backoff(&mut self) -> Duration {
        self.failures = self.failures.saturating_add(1);
        let exp = self.base_backoff.saturating_mul(1 << self.failures.min(16).saturating_sub(1));
        let d = exp.min(self.max_backoff);
        // ±20 %, from the clock: enough to keep a fleet restarted together from retrying
        // in step, without a random-number crate.
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().subsec_nanos();
        let jitter = 0.8 + 0.4 * (nanos % 1000) as f64 / 1000.0;
        d.mul_f64(jitter)
    }

    fn connection(&mut self, key: &Key) -> Result<&mut (Connection, Hello), CloseError> {
        if !self.conns.contains_key(key) {
            let c = Connection::open(&self.cfg.url, &self.cfg.api_key, &key.0, &key.1)?;
            self.conns.insert(key.clone(), c);
        }
        Ok(self.conns.get_mut(key).expect("just inserted"))
    }

    /// The same id for the same entries every time they are sent, so a retry after a lost
    /// ack is one the gateway can recognise. The limits are part of it: after the gateway
    /// changes them, chunk 0 holds different entries and must not be taken for the old one.
    fn batch_id(&self, path: &Path, group: usize, hello: &Hello, chunk: usize) -> String {
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("file");
        format!("{}-{stem}-{group}-{}x{}-{chunk}", self.cfg.instance, hello.max_entries_per_batch, hello.max_batch_bytes)
    }

    pub fn step(&mut self) -> Step {
        if self.last_maintain.is_none_or(|t| t.elapsed() >= MAINTAIN_EVERY) {
            self.maintain();
        }
        let files = match spool::oldest(&self.cfg.spool, usize::MAX) {
            Ok(f) => {
                let now = Instant::now();
                let refused = |p: &PathBuf| {
                    self.refused_files.get(p).is_some_and(|k| self.refused.get(k).is_some_and(|until| now < *until))
                };
                f.into_iter()
                    .filter(|p| !self.unreadable.contains(p) && !self.undeletable.contains(p) && !refused(p))
                    .take(16)
                    .collect::<Vec<_>>()
            }
            Err(e) => {
                eprintln!("logerhub-agent ship: cannot list the spool {}: {e}", self.cfg.spool.display());
                return Step::Blocked(self.backoff());
            }
        };
        if files.is_empty() {
            return Step::Idle;
        }
        let mut progress = false;
        for path in files {
            match self.ship_file(&path) {
                Ok(true) => progress = true,
                Ok(false) => {}
                Err(wait) => return Step::Blocked(wait),
            }
        }
        if progress {
            self.failures = 0;
            Step::Progress
        } else {
            Step::Idle
        }
    }

    /// `Ok(true)` once the file is sent and deleted, `Ok(false)` for one that vanished or
    /// was removed as unreadable, `Err(wait)` to stop and retry later.
    fn ship_file(&mut self, path: &PathBuf) -> Result<bool, Duration> {
        let file = match spool::read(path) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            // Not a file any writer produces — too big, not a regular file. Left in place
            // it would be refused before every other file for ever. Its lines cannot be
            // counted, so the loss is reported here.
            Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                eprintln!("logerhub-agent ship: removing spool file {}: {e}", path.display());
                let _ = std::fs::remove_file(path);
                return Ok(false);
            }
            Err(e) => {
                if self.unreadable.insert(path.clone()) {
                    eprintln!("logerhub-agent ship: cannot read spool file {}, skipping it for now: {e}", path.display());
                }
                return Ok(false);
            }
        };
        if file.skipped > 0 && self.counted_skips.insert(path.clone()) {
            self.dropped += file.skipped as u64;
        }
        let mut groups: Vec<(Key, Vec<Entry>)> = Vec::new();
        for line in file.lines {
            let key = (line.service, line.env);
            let mut entry = line.entry;
            entry.dims.insert("instance".into(), self.cfg.instance.clone());
            match groups.iter_mut().find(|(k, _)| *k == key) {
                Some((_, v)) => v.push(entry),
                None => groups.push((key, vec![entry])),
            }
        }
        for (group, (key, mut entries)) in groups.into_iter().enumerate() {
            if self.refused.get(&key).is_some_and(|until| Instant::now() < *until) {
                self.refused_files.insert(path.clone(), key);
                return Ok(false);
            }
            let hello = match self.connection(&key) {
                Ok((_, h)) => *h,
                Err(CloseError::Fatal(why)) => {
                    eprintln!("logerhub-agent ship: {why}");
                    return Err(self.max_backoff);
                }
                Err(CloseError::Refused(why)) => {
                    // This file waits; files for other services carry on.
                    eprintln!("logerhub-agent ship: {why}");
                    self.refused.insert(key.clone(), Instant::now() + self.refuse_for);
                    self.refused_files.insert(path.clone(), key);
                    return Ok(false);
                }
                Err(CloseError::Retry(why)) => {
                    eprintln!("logerhub-agent ship: {why}");
                    return Err(self.backoff());
                }
            };
            // An entry no batch can hold would be refused for ever and hold the file with it.
            // Writers never produce one; a damaged or hand-made file can.
            let max = hello.max_batch_bytes.saturating_sub(FRAME_OVERHEAD);
            let before = entries.len();
            entries.retain(|e| serde_json::to_string(e).map(|t| t.len() <= max).unwrap_or(false));
            if entries.len() < before {
                eprintln!("logerhub-agent ship: dropped {} entries too big for any batch", before - entries.len());
                self.dropped += (before - entries.len()) as u64;
            }
            for (n, chunk) in chunks(&entries, &hello).into_iter().enumerate() {
                let id = self.batch_id(path, group, &hello, n);
                if self.acked.get(path).is_some_and(|a| a.contains(&id)) {
                    continue;
                }
                let dropped = self.dropped;
                let sent = self.conns.get_mut(&key).expect("connected above").0.send_batch(&id, chunk, dropped);
                match sent {
                    Ok(Outcome::Ack) => {
                        self.dropped = 0;
                        self.acked.entry(path.clone()).or_default().insert(id);
                    }
                    Ok(Outcome::Nack { retryable: false, reason }) => {
                        eprintln!("logerhub-agent ship: the gateway refused {} entries for good: {reason}", chunk.len());
                        self.dropped += chunk.len() as u64;
                        self.acked.entry(path.clone()).or_default().insert(id);
                    }
                    Ok(Outcome::Nack { retryable: true, reason }) => {
                        eprintln!("logerhub-agent ship: the gateway asked to retry: {reason}");
                        return Err(self.backoff());
                    }
                    Err(e) => {
                        eprintln!("logerhub-agent ship: {e}");
                        self.conns.remove(&key);
                        return Err(self.backoff());
                    }
                }
            }
        }
        self.acked.remove(path);
        self.counted_skips.remove(path);
        self.refused_files.remove(path);
        if let Err(e) = std::fs::remove_file(path) {
            if e.kind() != io::ErrorKind::NotFound {
                eprintln!("logerhub-agent ship: sent {} but cannot delete it, and will not send it again: {e}", path.display());
                self.undeletable.insert(path.clone());
                return Err(self.backoff());
            }
        }
        Ok(true)
    }

    pub fn close(&mut self) {
        for (_, (c, _)) in self.conns.drain() {
            c.close();
        }
    }
}

/// Consecutive runs of entries within the gateway's entry and byte limits.
fn chunks<'a>(entries: &'a [Entry], hello: &Hello) -> Vec<&'a [Entry]> {
    let max_bytes = hello.max_batch_bytes.saturating_sub(FRAME_OVERHEAD).max(1);
    let mut out = Vec::new();
    let (mut start, mut bytes) = (0, 0);
    for (i, e) in entries.iter().enumerate() {
        let size = serde_json::to_string(e).map(|s| s.len() + 1).unwrap_or(0);
        if i > start && (i - start >= hello.max_entries_per_batch.max(1) || bytes + size > max_bytes) {
            out.push(&entries[start..i]);
            start = i;
            bytes = 0;
        }
        bytes += size;
    }
    if start < entries.len() {
        out.push(&entries[start..]);
    }
    out
}

/// `logerhub-agent ship`, until SIGTERM or SIGINT.
pub fn run_ship(cfg: ShipConfig) -> io::Result<()> {
    let stop = Arc::new(AtomicBool::new(false));
    signal_hook::flag::register(signal_hook::consts::SIGTERM, stop.clone())?;
    signal_hook::flag::register(signal_hook::consts::SIGINT, stop.clone())?;
    let mut s = Shipper::new(cfg);
    while !stop.load(Ordering::Relaxed) {
        let wait = match s.step() {
            Step::Progress => continue,
            Step::Idle => Duration::from_millis(250),
            Step::Blocked(d) => d,
        };
        let until = Instant::now() + wait;
        while Instant::now() < until && !stop.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(100).min(until - Instant::now()));
        }
    }
    s.close();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::spool::{self, SpoolWriter};
    use crate::tail::tests::tempdir;
    use crate::transport::{CloseError, Connection};
    use crate::wire::SpoolLine;
    use serde_json::{Value, json};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};
    use tungstenite::Message;
    use tungstenite::protocol::CloseFrame;
    use tungstenite::protocol::frame::coding::CloseCode;

    #[derive(Clone, Copy)]
    enum Reply {
        Ack,
        /// Read the batch, then drop the socket without answering.
        Vanish,
        NackFatal,
        Close(u16),
        /// First in a connection's script: advertise this maxEntriesPerBatch in hello.
        Hello(u64),
    }

    /// A gateway stand-in: one script of replies per connection, in order. Returns the
    /// address and every batch frame it received.
    fn gateway(script: Vec<Vec<Reply>>) -> (String, Arc<Mutex<Vec<Value>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/v1/stream", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        std::thread::spawn(move || {
            for mut replies in script {
                let Ok((stream, _)) = listener.accept() else { return };
                let mut ws = tungstenite::accept(stream).unwrap();
                if let Some(Reply::Close(code)) = replies.first() {
                    let _ = ws.close(Some(CloseFrame { code: CloseCode::from(*code), reason: "no".into() }));
                    let _ = ws.flush();
                    let _ = ws.read();
                    continue;
                }
                let mut max_entries = 500;
                if let Some(Reply::Hello(n)) = replies.first() {
                    max_entries = *n;
                    replies.remove(0);
                }
                ws.send(Message::text(json!({ "t": "hello", "maxEntriesPerBatch": max_entries, "maxBatchBytes": 1048576, "ackWindow": 8 }).to_string())).unwrap();
                for reply in replies {
                    let frame: Value = loop {
                        match ws.read() {
                            Ok(Message::Text(t)) => break serde_json::from_str(&t).unwrap(),
                            Ok(_) => continue,
                            Err(_) => return,
                        }
                    };
                    let id = frame["id"].clone();
                    seen2.lock().unwrap().push(frame);
                    match reply {
                        Reply::Ack => ws.send(Message::text(json!({ "t": "ack", "id": id }).to_string())).unwrap(),
                        Reply::NackFatal => ws
                            .send(Message::text(json!({ "t": "nack", "id": id, "reason": "env out of scope", "retryable": false }).to_string()))
                            .unwrap(),
                        Reply::Vanish => break,
                        Reply::Close(_) | Reply::Hello(_) => unreachable!(),
                    }
                }
            }
        });
        (url, seen)
    }

    fn cfg(dir: &std::path::Path, url: &str) -> ShipConfig {
        ShipConfig {
            url: url.into(),
            api_key: "lgb_test".into(),
            spool: dir.into(),
            instance: "edge-a".into(),
            max_bytes: u64::MAX,
            max_age: Duration::from_secs(3600),
        }
    }

    fn spool_lines(dir: &std::path::Path, n: usize, msg: &str) {
        let mut w = SpoolWriter::new(dir).unwrap();
        for i in 0..n {
            w.push(SpoolLine { service: "edge-nginx".into(), env: "prod".into(), entry: crate::parse::plain(&format!("{msg}{i}")) });
        }
        w.flush().unwrap();
    }

    fn quick(cfg: ShipConfig) -> Shipper {
        let mut s = Shipper::new(cfg);
        s.base_backoff = Duration::ZERO;
        s.max_backoff = Duration::ZERO;
        s
    }

    fn run_until_empty(s: &mut Shipper, dir: &std::path::Path) {
        for _ in 0..20 {
            s.step();
            if spool::oldest(dir, 10).unwrap().is_empty() {
                return;
            }
        }
    }

    #[test]
    fn an_acked_file_is_deleted_and_its_entries_carry_the_instance() {
        let dir = tempdir();
        spool_lines(&dir, 3, "line");
        let (url, seen) = gateway(vec![vec![Reply::Ack]]);
        let mut s = quick(cfg(&dir, &url));
        run_until_empty(&mut s, &dir);
        assert!(spool::oldest(&dir, 10).unwrap().is_empty());
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0]["t"], "batch");
        let entries = seen[0]["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 3);
        assert!(entries.iter().all(|e| e["dims"]["instance"] == "edge-a"));
        assert!(seen[0].get("droppedSinceLast").is_none());
    }

    #[test]
    fn a_batch_lost_before_its_ack_is_sent_again_and_then_deleted() {
        let dir = tempdir();
        spool_lines(&dir, 2, "line");
        let (url, seen) = gateway(vec![vec![Reply::Vanish], vec![Reply::Ack]]);
        let mut s = quick(cfg(&dir, &url));
        run_until_empty(&mut s, &dir);
        assert!(spool::oldest(&dir, 10).unwrap().is_empty());
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2, "sent, lost, sent again");
        assert_eq!(seen[0]["entries"], seen[1]["entries"]);
    }

    #[test]
    fn a_batch_refused_for_good_is_dropped_and_reported_in_the_next() {
        let dir = tempdir();
        spool_lines(&dir, 2, "first");
        spool_lines(&dir, 1, "second");
        let (url, seen) = gateway(vec![vec![Reply::NackFatal, Reply::Ack]]);
        let mut s = quick(cfg(&dir, &url));
        run_until_empty(&mut s, &dir);
        assert!(spool::oldest(&dir, 10).unwrap().is_empty());
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[1]["droppedSinceLast"], 2);
    }

    #[test]
    fn a_refused_key_is_fatal_and_says_why() {
        let (url, _) = gateway(vec![vec![Reply::Close(4401)]]);
        match Connection::open(&url, "lgb_bad", "edge-nginx", "prod") {
            Err(CloseError::Fatal(why)) => assert!(why.contains("4401"), "{why}"),
            Err(other) => panic!("wanted fatal, got {other:?}"),
            Ok(_) => panic!("wanted fatal, got a connection"),
        }
    }

    #[test]
    fn a_gateway_that_never_answers_the_handshake_times_out() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/v1/stream", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let held = listener.accept();
            std::thread::sleep(Duration::from_secs(30));
            drop(held);
        });
        let started = std::time::Instant::now();
        assert!(matches!(Connection::open(&url, "k", "s", "e"), Err(CloseError::Retry(_))));
        assert!(started.elapsed() < Duration::from_secs(15), "{:?}", started.elapsed());
    }

    #[test]
    fn too_many_connections_is_retried_not_fatal() {
        let (url, _) = gateway(vec![vec![Reply::Close(4429)]]);
        assert!(matches!(Connection::open(&url, "k", "s", "e"), Err(CloseError::Retry(_))));
    }

    #[test]
    fn a_file_that_cannot_be_read_does_not_hold_the_queue() {
        let dir = tempdir();
        let bad = dir.join("0000000000001-1-000001.jsonl");
        std::fs::File::create(&bad).unwrap().set_len(spool::MAX_FILE_BYTES + 1).unwrap();
        spool_lines(&dir, 1, "good");
        let (url, seen) = gateway(vec![vec![Reply::Ack]]);
        let mut s = quick(cfg(&dir, &url));
        run_until_empty(&mut s, &dir);
        assert!(spool::oldest(&dir, 10).unwrap().is_empty());
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    fn spool_service(dir: &std::path::Path, service: &str) {
        let mut w = SpoolWriter::new(dir).unwrap();
        w.push(SpoolLine { service: service.into(), env: "prod".into(), entry: crate::parse::plain("x") });
        w.flush().unwrap();
    }

    #[test]
    fn a_service_the_key_may_not_write_does_not_block_the_others() {
        let dir = tempdir();
        spool_service(&dir, "not-in-scope");
        spool_service(&dir, "edge-nginx");
        let (url, seen) = gateway(vec![vec![Reply::Close(4403)], vec![Reply::Ack]]);
        let mut s = quick(cfg(&dir, &url));
        for _ in 0..5 {
            s.step();
        }
        let left = spool::oldest(&dir, 10).unwrap();
        assert_eq!(left.len(), 1, "the refused file is kept");
        assert_eq!(spool::read(&left[0]).unwrap().lines[0].service, "not-in-scope");
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn an_entry_bigger_than_a_batch_is_dropped_not_wedged() {
        let dir = tempdir();
        let huge = SpoolLine { service: "edge-nginx".into(), env: "prod".into(), entry: crate::parse::plain(&"x".repeat(1_100_000)) };
        let fine = SpoolLine { service: "edge-nginx".into(), env: "prod".into(), entry: crate::parse::plain("fine") };
        let text = format!("{}\n{}\n", serde_json::to_string(&huge).unwrap(), serde_json::to_string(&fine).unwrap());
        std::fs::write(dir.join("0000000000001-1-000001.jsonl"), text).unwrap();
        let (url, seen) = gateway(vec![vec![Reply::Ack]]);
        let mut s = quick(cfg(&dir, &url));
        run_until_empty(&mut s, &dir);
        assert!(spool::oldest(&dir, 10).unwrap().is_empty());
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0]["entries"].as_array().unwrap().len(), 1);
        assert_eq!(seen[0]["droppedSinceLast"], 1);
    }

    #[test]
    fn a_file_ship_may_not_read_is_kept_and_skipped() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir();
        spool_lines(&dir, 1, "locked");
        let locked = spool::oldest(&dir, 1).unwrap().remove(0);
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        spool_lines(&dir, 1, "open");
        let (url, seen) = gateway(vec![vec![Reply::Ack]]);
        let mut s = quick(cfg(&dir, &url));
        for _ in 0..3 {
            s.step();
        }
        assert!(locked.exists(), "a permission problem is the operator's to fix, not a reason to delete");
        assert_eq!(seen.lock().unwrap().len(), 1);
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o640)).unwrap();
    }

    #[test]
    fn a_retry_reuses_the_batch_id_so_the_gateway_can_drop_the_duplicate() {
        let dir = tempdir();
        spool_lines(&dir, 2, "line");
        let (url, seen) = gateway(vec![vec![Reply::Vanish], vec![Reply::Ack]]);
        let mut s = quick(cfg(&dir, &url));
        run_until_empty(&mut s, &dir);
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0]["id"], seen[1]["id"]);
    }

    #[test]
    fn refused_files_do_not_fill_the_window_other_services_need() {
        let dir = tempdir();
        for _ in 0..20 {
            spool_service(&dir, "not-in-scope");
        }
        spool_service(&dir, "edge-nginx");
        let (url, seen) = gateway(vec![vec![Reply::Close(4403)], vec![Reply::Ack]]);
        let mut s = quick(cfg(&dir, &url));
        s.refuse_for = Duration::from_secs(60);
        for _ in 0..5 {
            s.step();
        }
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1, "the edge-nginx file got past twenty refused ones");
        assert_eq!(spool::oldest(&dir, 100).unwrap().len(), 20);
    }

    #[test]
    fn a_file_that_cannot_be_deleted_is_not_sent_again_and_again() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir();
        spool_lines(&dir, 1, "sticky");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let (url, seen) = gateway(vec![vec![Reply::Ack, Reply::Ack, Reply::Ack]]);
        let mut s = quick(cfg(&dir, &url));
        for _ in 0..5 {
            s.step();
        }
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_retry_after_the_gateway_changed_its_limits_loses_nothing() {
        let dir = tempdir();
        spool_lines(&dir, 3, "line");
        // First connection takes one entry per batch, acks the first and vanishes on the
        // second; the next one takes 500. Chunk 0 means something else now.
        let (url, seen) = gateway(vec![vec![Reply::Hello(1), Reply::Ack, Reply::Vanish], vec![Reply::Ack, Reply::Ack]]);
        let mut s = quick(cfg(&dir, &url));
        run_until_empty(&mut s, &dir);
        let seen = seen.lock().unwrap();
        let after: Vec<String> = seen[2..].iter().flat_map(|f| f["entries"].as_array().unwrap().iter().map(|e| e["msg"].as_str().unwrap().to_string())).collect();
        for want in ["line1", "line2"] {
            assert!(after.iter().any(|m| m == want), "{want} lost: {after:?}");
        }
    }

    #[test]
    fn lines_pruned_from_the_spool_are_reported() {
        let dir = tempdir();
        spool_lines(&dir, 4, "old");
        let mut c = cfg(&dir, "ws://127.0.0.1:9/unused");
        c.max_age = Duration::ZERO;
        let mut s = quick(c);
        s.maintain();
        assert!(spool::oldest(&dir, 10).unwrap().is_empty());
        spool_lines(&dir, 1, "new");
        let (url, seen) = gateway(vec![vec![Reply::Ack]]);
        s.cfg.url = url;
        s.cfg.max_age = Duration::from_secs(3600);
        run_until_empty(&mut s, &dir);
        assert_eq!(seen.lock().unwrap()[0]["droppedSinceLast"], 4);
    }
}
