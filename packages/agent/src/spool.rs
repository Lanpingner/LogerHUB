//! The spool: the whole interface between the writers (`sink`, `pipe`, `ban`) and `ship`.
//!
//! A directory of JSON-lines files, one per flush. Each is written under a dot-prefixed
//! temporary name, synced, and renamed into place, so a crash mid-write leaves either the
//! whole file or a dot-file that is never read. `ship` deletes a file once every entry in
//! it is acknowledged, and prunes the oldest past a byte budget and an age.

use std::fs::{self, DirBuilder, File, OpenOptions};
use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::wire::SpoolLine;

pub const FLUSH_LINES: usize = 500;
pub const FLUSH_AFTER: Duration = Duration::from_secs(1);
pub const BUFFER_FACTOR: usize = 20;
pub const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
/// The largest spool line, which is Loki's own line limit: a bigger entry would be refused
/// downstream anyway, and a file of `FLUSH_LINES` of them still fits in `MAX_FILE_BYTES`
/// only because files are split by bytes too.
pub const MAX_LINE_BYTES: usize = 262_144;
/// What a cut-down message keeps.
const TRUNCATED_MSG_BYTES: usize = 4096;

/// Process-wide, so two writer threads in one process never pick the same name.
static SEQ: AtomicU64 = AtomicU64::new(0);

pub struct SpoolWriter {
    dir: PathBuf,
    max_lines: usize,
    max_age: Duration,
    buf: VecDeque<SpoolLine>,
    first_at: Option<Instant>,
    dropped: u64,
    max_file_bytes: u64,
    /// After a failed write, `flush_if_due` waits until here rather than retrying on every
    /// line while the disk is full.
    retry_at: Option<Instant>,
}

impl SpoolWriter {
    pub fn new(dir: &Path) -> io::Result<Self> {
        Self::with_limits(dir, FLUSH_LINES, FLUSH_AFTER)
    }

    /// Creates the directory if it is missing, `0770`. The setgid bit that makes files
    /// inherit the `logerhub` group is the operator's to set (`chmod 2770`): Linux ignores
    /// it in `mkdir`'s mode.
    pub fn with_limits(dir: &Path, max_lines: usize, max_age: Duration) -> io::Result<Self> {
        if !dir.is_dir() {
            DirBuilder::new().recursive(true).mode(0o770).create(dir)?;
        }
        Ok(SpoolWriter {
            dir: dir.to_path_buf(),
            max_lines: max_lines.max(1),
            max_age,
            buf: VecDeque::new(),
            first_at: None,
            dropped: 0,
            max_file_bytes: MAX_FILE_BYTES,
            retry_at: None,
        })
    }

    /// Buffers a line. While writes are failing the buffer is held to `BUFFER_FACTOR`
    /// files' worth and the oldest lines are dropped and counted, so a full disk costs
    /// lines rather than all the memory the host has.
    pub fn push(&mut self, mut line: SpoolLine) {
        cut_down(&mut line);
        if self.buf.is_empty() {
            self.first_at = Some(Instant::now());
        }
        if self.buf.len() >= self.max_lines * BUFFER_FACTOR {
            self.buf.pop_front();
            self.dropped += 1;
        }
        self.buf.push_back(line);
    }

    /// Lines dropped because the buffer was full while writes failed.
    /// Files are split before they would pass this. `MAX_FILE_BYTES` unless a test says
    /// otherwise; never above it, or `read` would refuse what was written.
    pub fn with_max_file_bytes(mut self, n: u64) -> Self {
        self.max_file_bytes = n.min(MAX_FILE_BYTES);
        self
    }

    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    pub fn pending(&self) -> usize {
        self.buf.len()
    }

    /// Flushes when `max_lines` are waiting, or the oldest has waited `max_age` — but not
    /// within a second of a failed write.
    pub fn flush_if_due(&mut self) -> io::Result<Option<PathBuf>> {
        if self.retry_at.is_some_and(|t| Instant::now() < t) {
            return Ok(None);
        }
        let old = self.first_at.is_some_and(|t| t.elapsed() >= self.max_age);
        if self.buf.len() >= self.max_lines || (old && !self.buf.is_empty()) { self.flush() } else { Ok(None) }
    }

    /// Writes everything waiting, as files of at most `max_lines` lines and
    /// `max_file_bytes` bytes, and returns the last path; `None` when empty. On error the
    /// unwritten lines stay buffered.
    pub fn flush(&mut self) -> io::Result<Option<PathBuf>> {
        let mut last = None;
        while !self.buf.is_empty() {
            let (text, n) = self.next_file_text()?;
            match self.write_file(&text) {
                Ok(path) => {
                    self.buf.drain(..n);
                    last = Some(path);
                }
                Err(e) => {
                    self.retry_at = Some(Instant::now() + Duration::from_secs(1));
                    return Err(e);
                }
            }
        }
        self.first_at = None;
        self.retry_at = None;
        Ok(last)
    }

    /// As many buffered lines as fit in one file, and how many that is: at least one.
    fn next_file_text(&self) -> io::Result<(String, usize)> {
        let mut text = String::new();
        let mut n = 0;
        for line in self.buf.iter().take(self.max_lines) {
            let json = serde_json::to_string(line).map_err(io::Error::other)?;
            if n > 0 && (text.len() + json.len() + 1) as u64 > self.max_file_bytes {
                break;
            }
            text.push_str(&json);
            text.push('\n');
            n += 1;
        }
        Ok((text, n))
    }

    fn write_file(&self, text: &str) -> io::Result<PathBuf> {
        let ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
        let name = format!("{ms:013}-{}-{:06}.jsonl", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed));
        let tmp = self.dir.join(format!(".{name}.tmp"));
        let path = self.dir.join(&name);
        let written = (|| {
            // The mode is set at creation, never by a chmod after: between the two the file
            // would exist with whatever the umask allowed.
            let mut f = OpenOptions::new().write(true).create_new(true).mode(0o640).open(&tmp)?;
            // The umask can only narrow the mode `open` asks for, and a writer started by
            // fail2ban often runs under 077. Set exactly 0640 on the descriptor, before the
            // file has its real name, so ship can always read what was written.
            f.set_permissions(fs::Permissions::from_mode(0o640))?;
            f.write_all(text.as_bytes())?;
            f.sync_all()?;
            fs::rename(&tmp, &path)?;
            // The rename is durable only once the directory entry is.
            File::open(&self.dir)?.sync_all()
        })();
        match written {
            Ok(()) => Ok(path),
            Err(e) => {
                let _ = fs::remove_file(&tmp);
                Err(e)
            }
        }
    }
}

/// Brings a line under `MAX_LINE_BYTES`: the message is cut and marked, the structured
/// fields replaced by `{"truncated": true}`, and if that is still too big the dims go too.
fn cut_down(line: &mut SpoolLine) {
    let size = |l: &SpoolLine| serde_json::to_string(l).map(|t| t.len()).unwrap_or(usize::MAX);
    if size(line) <= MAX_LINE_BYTES {
        return;
    }
    let msg = &mut line.entry.msg;
    if msg.len() > TRUNCATED_MSG_BYTES {
        let mut end = TRUNCATED_MSG_BYTES;
        while !msg.is_char_boundary(end) {
            end -= 1;
        }
        msg.truncate(end);
    }
    msg.push_str(" [truncated]");
    line.entry.meta = serde_json::json!({ "truncated": true });
    if size(line) > MAX_LINE_BYTES {
        line.entry.dims.clear();
    }
}

#[derive(Debug)]
pub struct SpoolFile {
    pub path: PathBuf,
    pub lines: Vec<SpoolLine>,
    /// Lines that were not valid JSON: counted, never fatal, so one damaged line cannot
    /// wedge `ship` on a file forever.
    pub skipped: usize,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct PruneReport {
    pub files: usize,
    pub lines: usize,
}

fn is_spool_name(path: &Path) -> bool {
    path.file_name().and_then(|n| n.to_str()).is_some_and(|n| !n.starts_with('.') && n.ends_with(".jsonl"))
}

/// Regular files only. Anyone in the spool's group can create entries in it, so a symlink
/// or a fifo there is not a writer's output and is never listed, read or followed.
fn spool_files(dir: &Path) -> io::Result<Vec<PathBuf>> {
    let mut out: Vec<PathBuf> = fs::read_dir(dir)?
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .map(|e| e.path())
        .filter(|p| is_spool_name(p))
        .collect();
    out.sort();
    Ok(out)
}

/// The oldest `limit` complete files, by name — which is by write time.
pub fn oldest(dir: &Path, limit: usize) -> io::Result<Vec<PathBuf>> {
    let mut files = spool_files(dir)?;
    files.truncate(limit);
    Ok(files)
}

/// The file's bytes, opened without following a link and refused unless it is a regular
/// file of at most `MAX_FILE_BYTES`. `O_NONBLOCK` so a fifo cannot hang the open.
fn read_bytes(path: &Path) -> io::Result<Vec<u8>> {
    let f = OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path)?;
    let meta = f.metadata()?;
    if !meta.is_file() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "not a regular file"));
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "larger than any writer produces"));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    f.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "grew past the limit while read"));
    }
    Ok(bytes)
}

pub fn read(path: &Path) -> io::Result<SpoolFile> {
    let bytes = read_bytes(path)?;
    let mut lines = Vec::new();
    let mut skipped = 0;
    for raw in bytes.split(|&b| b == b'\n').filter(|l| !l.iter().all(u8::is_ascii_whitespace)) {
        match serde_json::from_slice::<SpoolLine>(raw) {
            Ok(l) => lines.push(l),
            Err(_) => skipped += 1,
        }
    }
    Ok(SpoolFile { path: path.to_path_buf(), lines, skipped })
}

fn age(path: &Path) -> Duration {
    fs::symlink_metadata(path).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).unwrap_or_default()
}

fn line_count(path: &Path) -> usize {
    read_bytes(path).map(|b| b.iter().filter(|&&c| c == b'\n').count()).unwrap_or(0)
}

/// Removes files older than `max_age`, then the oldest until the rest fit in `max_bytes`.
pub fn prune(dir: &Path, max_bytes: u64, max_age: Duration) -> io::Result<PruneReport> {
    let mut report = PruneReport::default();
    let remove = |p: &Path, report: &mut PruneReport| {
        let lines = line_count(p);
        if fs::remove_file(p).is_ok() {
            report.files += 1;
            report.lines += lines;
        }
    };
    let mut kept = Vec::new();
    for p in spool_files(dir)? {
        if age(&p) >= max_age { remove(&p, &mut report) } else { kept.push(p) }
    }
    let size = |p: &PathBuf| fs::symlink_metadata(p).map(|m| m.len()).unwrap_or(0);
    let mut total: u64 = kept.iter().map(size).sum();
    for p in &kept {
        if total <= max_bytes {
            break;
        }
        total -= size(p);
        remove(p, &mut report);
    }
    Ok(report)
}

/// Removes temporary files a crashed writer left behind, once older than `older_than`.
pub fn remove_stale_temps(dir: &Path, older_than: Duration) -> io::Result<usize> {
    let mut removed = 0;
    for e in fs::read_dir(dir)?.flatten() {
        let p = e.path();
        let is_temp = p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with('.') && n.ends_with(".tmp"));
        if is_temp && age(&p) >= older_than && fs::remove_file(&p).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse::plain;

    fn tempdir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("lgb-spool-{}-{}", std::process::id(), rand_suffix()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn rand_suffix() -> u128 {
        use std::sync::atomic::{AtomicU64, Ordering};
        static N: AtomicU64 = AtomicU64::new(0);
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
            + N.fetch_add(1, Ordering::Relaxed) as u128
    }

    fn line(msg: &str) -> SpoolLine {
        SpoolLine { service: "edge-nginx".into(), env: "prod".into(), entry: plain(msg) }
    }

    #[test]
    fn two_flushes_make_two_files_in_write_order() {
        let dir = tempdir();
        let mut w = SpoolWriter::new(&dir).unwrap();
        w.push(line("one"));
        let a = w.flush().unwrap().unwrap();
        w.push(line("two"));
        w.push(line("three"));
        let b = w.flush().unwrap().unwrap();
        assert_eq!(oldest(&dir, 10).unwrap(), vec![a.clone(), b.clone()]);
        assert_eq!(read(&a).unwrap().lines.iter().map(|l| l.entry.msg.as_str()).collect::<Vec<_>>(), ["one"]);
        assert_eq!(read(&b).unwrap().lines.len(), 2);
        assert_eq!(w.pending(), 0);
    }

    #[test]
    fn nothing_is_written_when_there_is_nothing_to_write() {
        let dir = tempdir();
        let mut w = SpoolWriter::new(&dir).unwrap();
        assert_eq!(w.flush().unwrap(), None);
        assert!(oldest(&dir, 10).unwrap().is_empty());
    }

    #[test]
    fn flushes_when_full_or_when_old_enough() {
        let dir = tempdir();
        let mut w = SpoolWriter::with_limits(&dir, 2, Duration::from_millis(50)).unwrap();
        w.push(line("a"));
        assert_eq!(w.flush_if_due().unwrap(), None);
        w.push(line("b"));
        assert!(w.flush_if_due().unwrap().is_some(), "two lines is full");
        w.push(line("c"));
        assert_eq!(w.flush_if_due().unwrap(), None);
        std::thread::sleep(Duration::from_millis(60));
        assert!(w.flush_if_due().unwrap().is_some(), "the oldest line waited long enough");
    }

    #[test]
    fn a_half_written_temp_file_is_never_read_and_is_cleaned_up() {
        let dir = tempdir();
        std::fs::write(dir.join(".123-1-000001.jsonl.tmp"), "{\"half").unwrap();
        assert!(oldest(&dir, 10).unwrap().is_empty());
        assert_eq!(remove_stale_temps(&dir, Duration::from_secs(3600)).unwrap(), 0, "too young to remove");
        assert_eq!(remove_stale_temps(&dir, Duration::ZERO).unwrap(), 1);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
    }

    #[test]
    fn a_corrupt_line_is_skipped_not_fatal() {
        let dir = tempdir();
        let mut w = SpoolWriter::new(&dir).unwrap();
        w.push(line("first"));
        w.push(line("last"));
        let path = w.flush().unwrap().unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        let (a, b) = text.split_once('\n').unwrap();
        std::fs::write(&path, format!("{a}\n{{not json\n{b}")).unwrap();
        let f = read(&path).unwrap();
        assert_eq!(f.lines.iter().map(|l| l.entry.msg.as_str()).collect::<Vec<_>>(), ["first", "last"]);
        assert_eq!(f.skipped, 1);
    }

    #[test]
    fn files_are_0640_whatever_the_umask() {
        let dir = tempdir();
        let old = unsafe { libc::umask(0) };
        let mut w = SpoolWriter::new(&dir).unwrap();
        w.push(line("x"));
        let path = w.flush().unwrap().unwrap();
        unsafe { libc::umask(old) };
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o640);
    }

    #[test]
    fn files_are_0640_under_a_strict_umask_too() {
        // fail2ban runs `ban` as root, often under umask 077: a 0600 file would be one
        // ship cannot read, stuck at the head of the queue.
        let dir = tempdir();
        let old = unsafe { libc::umask(0o077) };
        let mut w = SpoolWriter::new(&dir).unwrap();
        w.push(line("x"));
        let path = w.flush();
        unsafe { libc::umask(old) };
        let path = path.unwrap().unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o640);
    }

    #[test]
    fn prune_removes_the_oldest_first_past_the_budget() {
        let dir = tempdir();
        let mut w = SpoolWriter::new(&dir).unwrap();
        let mut paths = vec![];
        for n in 0..3 {
            for _ in 0..=n {
                w.push(line("some line long enough to have a size"));
            }
            paths.push(w.flush().unwrap().unwrap());
        }
        let newest = std::fs::metadata(&paths[2]).unwrap().len();
        let report = prune(&dir, newest, Duration::from_secs(3600)).unwrap();
        assert_eq!(report, PruneReport { files: 2, lines: 3 });
        assert_eq!(oldest(&dir, 10).unwrap(), vec![paths[2].clone()]);
    }

    #[test]
    fn a_writer_that_cannot_write_holds_a_bounded_buffer_and_counts_the_rest() {
        let dir = tempdir();
        let mut w = SpoolWriter::with_limits(&dir, 2, Duration::from_secs(60)).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        for n in 0..100 {
            w.push(line(&format!("l{n}")));
            let _ = w.flush_if_due();
        }
        assert!(w.flush().is_err());
        assert_eq!(w.pending(), 2 * BUFFER_FACTOR);
        assert_eq!(w.dropped(), 100 - 2 * BUFFER_FACTOR as u64);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        w.flush().unwrap();
        let files = oldest(&dir, 1000).unwrap();
        assert_eq!(files.len(), BUFFER_FACTOR, "written in files of at most max_lines");
        // The newest lines are the ones kept.
        let last = read(files.last().unwrap()).unwrap();
        assert_eq!(last.lines.last().unwrap().entry.msg, "l99");
    }

    #[test]
    fn a_symlink_planted_in_the_spool_is_never_read() {
        // Anyone in the spool's group can create entries in it. A link to ship.toml would
        // otherwise have ship send its own API key to the gateway as log lines.
        let dir = tempdir();
        let secret = dir.join("..").join(format!("lgb-secret-{}", rand_suffix()));
        std::fs::write(&secret, "{\"service\":\"x\",\"env\":\"y\",\"entry\":{\"ts\":\"t\",\"level\":\"info\",\"msg\":\"api_key\"}}\n").unwrap();
        let link = dir.join("0000000000001-1-000001.jsonl");
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        assert!(oldest(&dir, 10).unwrap().is_empty());
        assert!(read(&link).is_err());
        std::fs::remove_file(&secret).unwrap();
    }

    #[test]
    fn a_line_that_is_not_utf8_is_one_skipped_line() {
        let dir = tempdir();
        let mut w = SpoolWriter::new(&dir).unwrap();
        w.push(line("ok"));
        let path = w.flush().unwrap().unwrap();
        let mut bytes = std::fs::read(&path).unwrap();
        bytes.extend_from_slice(b"\xff\xfe\n");
        std::fs::write(&path, bytes).unwrap();
        let f = read(&path).unwrap();
        assert_eq!((f.lines.len(), f.skipped), (1, 1));
    }

    #[test]
    fn an_oversized_file_is_refused_not_read_into_memory() {
        let dir = tempdir();
        let path = dir.join("0000000000001-1-000001.jsonl");
        let f = std::fs::File::create(&path).unwrap();
        f.set_len(MAX_FILE_BYTES + 1).unwrap();
        assert_eq!(read(&path).unwrap_err().kind(), std::io::ErrorKind::InvalidData);
    }

    #[test]
    fn a_line_past_the_line_limit_is_cut_down_at_push() {
        let dir = tempdir();
        let mut w = SpoolWriter::new(&dir).unwrap();
        let mut big = line(&"x".repeat(MAX_LINE_BYTES * 2));
        big.entry.meta = serde_json::json!({ "proxy": { "ua": "y".repeat(MAX_LINE_BYTES) } });
        w.push(big);
        let path = w.flush().unwrap().unwrap();
        let back = read(&path).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.len() <= MAX_LINE_BYTES + 1, "{}", text.len());
        let e = &back.lines[0].entry;
        assert!(e.msg.ends_with("[truncated]"));
        assert_eq!(e.meta, serde_json::json!({ "truncated": true }));
    }

    #[test]
    fn files_are_split_by_bytes_as_well_as_lines() {
        let dir = tempdir();
        let mut w = SpoolWriter::with_limits(&dir, 500, Duration::from_secs(60)).unwrap().with_max_file_bytes(1000);
        for _ in 0..10 {
            w.push(line(&"z".repeat(300)));
        }
        w.flush().unwrap();
        let files = oldest(&dir, 100).unwrap();
        assert!(files.len() >= 4, "{}", files.len());
        for f in &files {
            assert!(std::fs::metadata(f).unwrap().len() <= 1000);
        }
        assert_eq!(files.iter().map(|f| read(f).unwrap().lines.len()).sum::<usize>(), 10);
    }

    #[test]
    fn prune_removes_files_older_than_the_age() {
        let dir = tempdir();
        let mut w = SpoolWriter::new(&dir).unwrap();
        w.push(line("old"));
        w.flush().unwrap();
        assert_eq!(prune(&dir, u64::MAX, Duration::ZERO).unwrap(), PruneReport { files: 1, lines: 1 });
    }
}
