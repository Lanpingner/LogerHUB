//! The spool: the whole interface between the writers (`sink`, `pipe`, `ban`) and `ship`.
//!
//! A directory of JSON-lines files, one per flush. Each is written under a dot-prefixed
//! temporary name, synced, and renamed into place, so a crash mid-write leaves either the
//! whole file or a dot-file that is never read. `ship` deletes a file once every entry in
//! it is acknowledged, and prunes the oldest past a byte budget and an age.

use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::wire::SpoolLine;

pub const FLUSH_LINES: usize = 500;
pub const FLUSH_AFTER: Duration = Duration::from_secs(1);

/// Process-wide, so two writer threads in one process never pick the same name.
static SEQ: AtomicU64 = AtomicU64::new(0);

pub struct SpoolWriter {
    dir: PathBuf,
    max_lines: usize,
    max_age: Duration,
    buf: Vec<SpoolLine>,
    first_at: Option<Instant>,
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
        Ok(SpoolWriter { dir: dir.to_path_buf(), max_lines: max_lines.max(1), max_age, buf: Vec::new(), first_at: None })
    }

    pub fn push(&mut self, line: SpoolLine) {
        if self.buf.is_empty() {
            self.first_at = Some(Instant::now());
        }
        self.buf.push(line);
    }

    pub fn pending(&self) -> usize {
        self.buf.len()
    }

    /// Flushes when `max_lines` are waiting, or the oldest has waited `max_age`.
    pub fn flush_if_due(&mut self) -> io::Result<Option<PathBuf>> {
        let old = self.first_at.is_some_and(|t| t.elapsed() >= self.max_age);
        if self.buf.len() >= self.max_lines || (old && !self.buf.is_empty()) { self.flush() } else { Ok(None) }
    }

    /// Writes everything waiting as one file and returns its final path; `None` when empty.
    /// On error the lines stay buffered, so the next flush retries them.
    pub fn flush(&mut self) -> io::Result<Option<PathBuf>> {
        if self.buf.is_empty() {
            return Ok(None);
        }
        let mut text = String::new();
        for line in &self.buf {
            text.push_str(&serde_json::to_string(line).map_err(io::Error::other)?);
            text.push('\n');
        }
        let ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
        let name = format!("{ms:013}-{}-{:06}.jsonl", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed));
        let tmp = self.dir.join(format!(".{name}.tmp"));
        let path = self.dir.join(&name);
        let written = (|| {
            // The mode is set at creation, never by a chmod after: between the two the file
            // would exist with whatever the umask allowed.
            let mut f = OpenOptions::new().write(true).create_new(true).mode(0o640).open(&tmp)?;
            f.write_all(text.as_bytes())?;
            f.sync_all()?;
            fs::rename(&tmp, &path)?;
            // The rename is durable only once the directory entry is.
            File::open(&self.dir)?.sync_all()
        })();
        if let Err(e) = written {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        self.buf.clear();
        self.first_at = None;
        Ok(Some(path))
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

fn is_spool_file(path: &Path) -> bool {
    path.file_name().and_then(|n| n.to_str()).is_some_and(|n| !n.starts_with('.') && n.ends_with(".jsonl"))
}

fn spool_files(dir: &Path) -> io::Result<Vec<PathBuf>> {
    let mut out: Vec<PathBuf> = fs::read_dir(dir)?.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| is_spool_file(p)).collect();
    out.sort();
    Ok(out)
}

/// The oldest `limit` complete files, by name — which is by write time.
pub fn oldest(dir: &Path, limit: usize) -> io::Result<Vec<PathBuf>> {
    let mut files = spool_files(dir)?;
    files.truncate(limit);
    Ok(files)
}

pub fn read(path: &Path) -> io::Result<SpoolFile> {
    let text = fs::read_to_string(path)?;
    let mut lines = Vec::new();
    let mut skipped = 0;
    for raw in text.lines().filter(|l| !l.trim().is_empty()) {
        match serde_json::from_str::<SpoolLine>(raw) {
            Ok(l) => lines.push(l),
            Err(_) => skipped += 1,
        }
    }
    Ok(SpoolFile { path: path.to_path_buf(), lines, skipped })
}

fn age(path: &Path) -> Duration {
    fs::metadata(path).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).unwrap_or_default()
}

fn line_count(path: &Path) -> usize {
    fs::read(path).map(|b| b.iter().filter(|&&c| c == b'\n').count()).unwrap_or(0)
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
    let size = |p: &PathBuf| fs::metadata(p).map(|m| m.len()).unwrap_or(0);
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
    use std::os::unix::fs::PermissionsExt;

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
    fn prune_removes_files_older_than_the_age() {
        let dir = tempdir();
        let mut w = SpoolWriter::new(&dir).unwrap();
        w.push(line("old"));
        w.flush().unwrap();
        assert_eq!(prune(&dir, u64::MAX, Duration::ZERO).unwrap(), PruneReport { files: 1, lines: 1 });
    }
}
