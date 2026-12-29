//! Following a log file the way `tail -F` does: by name, across rotation.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;

/// The most one poll reads, so a `--from-start` backfill of a large file goes out in
/// steps rather than in one allocation.
const MAX_READ: u64 = 4 * 1024 * 1024;

pub struct Tailer {
    path: PathBuf,
    file: Option<File>,
    inode: u64,
    /// Bytes read from the open file, the held partial line included.
    offset: u64,
    partial: Vec<u8>,
    saved: Option<(u64, u64)>,
    from_start: bool,
    /// Whether the first open has been tried. Any file opened after that is new, and read
    /// from the top whatever `from_start` says.
    opened_once: bool,
}

impl Tailer {
    /// Opens now if it can, so "start at the end" means the end when the agent started,
    /// not whenever the first poll happens to run. A file that is not there yet is opened
    /// by a later poll, from the top: it did not exist when we started, so all of it is new.
    pub fn open(path: PathBuf, saved: Option<(u64, u64)>, from_start: bool) -> Tailer {
        let mut t = Tailer { path, file: None, inode: 0, offset: 0, partial: Vec::new(), saved, from_start, opened_once: false };
        if t.open_current().is_err() {
            t.opened_once = true;
        }
        t
    }

    /// Complete lines appended since the last poll, newline (and `\r`) stripped. A last
    /// line with no newline yet is held until it gets one.
    pub fn poll(&mut self) -> io::Result<Vec<String>> {
        let mut lines = Vec::new();
        if self.file.is_none() {
            self.open_current()?;
        }
        self.read_available(&mut lines)?;

        match std::fs::metadata(&self.path) {
            // Renamed away and replaced: the old file is drained (above), so switch.
            Ok(m) if m.ino() != self.inode => {
                if !self.partial.is_empty() {
                    lines.push(lossy(&std::mem::take(&mut self.partial)));
                }
                self.file = None;
                self.open_current()?;
                self.read_available(&mut lines)?;
            }
            // Same file, shorter than what was read: copytruncate.
            Ok(m) if m.len() < self.offset => {
                self.partial.clear();
                self.offset = 0;
                if let Some(f) = self.file.as_mut() {
                    f.seek(SeekFrom::Start(0))?;
                }
                self.read_available(&mut lines)?;
            }
            // Unchanged, or the name is missing mid-rotation: keep the handle we have.
            _ => {}
        }
        Ok(lines)
    }

    /// The inode and the offset of the end of the last complete line returned.
    pub fn position(&self) -> (u64, u64) {
        (self.inode, self.offset - self.partial.len() as u64)
    }

    fn open_current(&mut self) -> io::Result<()> {
        let mut f = File::open(&self.path)?;
        let meta = f.metadata()?;
        let start = match self.saved.take() {
            Some((inode, offset)) if inode == meta.ino() && offset <= meta.len() => offset,
            // The saved file was rotated away while we were stopped: this one is new.
            Some(_) => 0,
            None if self.opened_once || self.from_start => 0,
            None => meta.len(),
        };
        f.seek(SeekFrom::Start(start))?;
        self.file = Some(f);
        self.inode = meta.ino();
        self.offset = start;
        self.partial.clear();
        self.opened_once = true;
        Ok(())
    }

    fn read_available(&mut self, lines: &mut Vec<String>) -> io::Result<()> {
        let Some(f) = self.file.as_mut() else { return Ok(()) };
        let mut buf = Vec::new();
        f.take(MAX_READ).read_to_end(&mut buf)?;
        self.offset += buf.len() as u64;
        self.partial.extend_from_slice(&buf);
        if let Some(last_nl) = self.partial.iter().rposition(|&b| b == b'\n') {
            let rest = self.partial.split_off(last_nl + 1);
            for raw in self.partial.split(|&b| b == b'\n').filter(|l| !l.is_empty()) {
                lines.push(lossy(raw));
            }
            self.partial = rest;
        }
        Ok(())
    }
}

fn lossy(raw: &[u8]) -> String {
    let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
    String::from_utf8_lossy(raw).into_owned()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::path::Path;

    pub(crate) fn tempdir() -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static N: AtomicU64 = AtomicU64::new(0);
        let d = std::env::temp_dir().join(format!("lgb-tail-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn append(path: &Path, text: &str) {
        OpenOptions::new().create(true).append(true).open(path).unwrap().write_all(text.as_bytes()).unwrap();
    }

    #[test]
    fn the_first_run_starts_at_the_end() {
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "old\n");
        let mut t = Tailer::open(log.clone(), None, false);
        assert!(t.poll().unwrap().is_empty());
        append(&log, "new\n");
        assert_eq!(t.poll().unwrap(), ["new"]);
    }

    #[test]
    fn from_start_reads_what_is_already_there() {
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "one\ntwo\n");
        let mut t = Tailer::open(log, None, true);
        assert_eq!(t.poll().unwrap(), ["one", "two"]);
    }

    #[test]
    fn a_partial_last_line_waits_for_its_newline() {
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "");
        let mut t = Tailer::open(log.clone(), None, false);
        t.poll().unwrap();
        append(&log, "a\nb");
        assert_eq!(t.poll().unwrap(), ["a"]);
        // The held half line is not counted as read: a restart now would read it again.
        assert_eq!(t.position().1, 2);
        append(&log, "\r\n");
        assert_eq!(t.poll().unwrap(), ["b"]);
    }

    #[test]
    fn rotation_by_rename_drains_the_old_file_first() {
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "");
        let mut t = Tailer::open(log.clone(), None, false);
        t.poll().unwrap();
        append(&log, "before\n");
        fs::rename(&log, dir.join("access.log.1")).unwrap();
        // nginx keeps writing to the renamed file until it reopens its logs.
        append(&dir.join("access.log.1"), "late\n");
        append(&log, "new\n");
        assert_eq!(t.poll().unwrap(), ["before", "late", "new"]);
        append(&log, "next\n");
        assert_eq!(t.poll().unwrap(), ["next"]);
    }

    #[test]
    fn copytruncate_starts_again_from_the_top() {
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "");
        let mut t = Tailer::open(log.clone(), None, false);
        append(&log, "aaaaaaaaaa\n");
        assert_eq!(t.poll().unwrap(), ["aaaaaaaaaa"]);
        OpenOptions::new().write(true).open(&log).unwrap().set_len(0).unwrap();
        append(&log, "x\n");
        assert_eq!(t.poll().unwrap(), ["x"]);
    }

    #[test]
    fn a_saved_position_resumes_without_repeats() {
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "");
        let mut t = Tailer::open(log.clone(), None, false);
        t.poll().unwrap();
        append(&log, "one\n");
        assert_eq!(t.poll().unwrap(), ["one"]);
        let saved = t.position();
        drop(t);
        append(&log, "two\n");
        let mut t = Tailer::open(log, Some(saved), false);
        assert_eq!(t.poll().unwrap(), ["two"]);
    }

    #[test]
    fn a_saved_inode_that_is_gone_means_the_file_rotated_while_stopped() {
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "rotated in\n");
        let mut t = Tailer::open(log, Some((u64::MAX, 5)), false);
        assert_eq!(t.poll().unwrap(), ["rotated in"]);
    }

    #[test]
    fn a_missing_file_is_an_error_until_it_appears() {
        let dir = tempdir();
        let log = dir.join("access.log");
        let mut t = Tailer::open(log.clone(), None, false);
        assert_eq!(t.poll().unwrap_err().kind(), io::ErrorKind::NotFound);
        append(&log, "first\n");
        // A file that appears after startup is new, so it is read from the top.
        assert_eq!(t.poll().unwrap(), ["first"]);
    }
}
