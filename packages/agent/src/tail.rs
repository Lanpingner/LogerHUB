//! Following a log file the way `tail -F` does: by name, across rotation.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::PathBuf;

/// The most one poll reads, so a `--from-start` backfill of a large file goes out in
/// steps rather than in one allocation.
const MAX_READ: u64 = 4 * 1024 * 1024;

/// The longest line kept. Past it the bytes are thrown away up to the next newline, so a
/// file that never writes one cannot take all the memory.
pub const MAX_LINE: usize = 1024 * 1024;

pub struct Tailer {
    path: PathBuf,
    file: Option<File>,
    inode: u64,
    /// Bytes read from the open file, the held partial line included.
    offset: u64,
    partial: Vec<u8>,
    /// Inside a line longer than `MAX_LINE`: drop bytes until the next newline.
    skipping: bool,
    saved: Option<(u64, u64)>,
    from_start: bool,
    max_read: u64,
    max_line: usize,
    /// The file rotated away, still open: nginx writes to it until it is told to reopen,
    /// which can be several polls after the new one appears.
    old: Option<Old>,
    /// Whether the first open has been tried. Any file opened after that is new, and read
    /// from the top whatever `from_start` says.
    opened_once: bool,
}

impl Tailer {
    /// Opens now if it can, so "start at the end" means the end when the agent started,
    /// not whenever the first poll happens to run. A file that is not there yet is opened
    /// by a later poll, from the top: it did not exist when we started, so all of it is new.
    pub fn open(path: PathBuf, saved: Option<(u64, u64)>, from_start: bool) -> Tailer {
        let mut t =
            Tailer {
            path,
            file: None,
            inode: 0,
            offset: 0,
            partial: Vec::new(),
            skipping: false,
            saved,
            from_start,
            max_read: MAX_READ,
            max_line: MAX_LINE,
            old: None,
            opened_once: false,
        };
        if t.open_current().is_err() {
            t.opened_once = true;
        }
        t
    }

    /// Small read and line limits, so the tests can cross them with small files.
    #[cfg(test)]
    pub(crate) fn limits(mut self, max_read: u64, max_line: usize) -> Self {
        self.max_read = max_read;
        self.max_line = max_line;
        self
    }

    /// Complete lines appended since the last poll, newline (and `\r`) stripped. A last
    /// line with no newline yet is held until it gets one.
    ///
    /// Once lines have been read, nothing after that turns them into an error: a rotation
    /// that cannot be followed yet is retried on the next poll, and the lines go out.
    pub fn poll(&mut self) -> io::Result<Vec<String>> {
        let mut lines = Vec::new();
        if self.file.is_none() {
            self.open_current()?;
        }
        // A full read means there may be more: finish this file before looking for another.
        if self.read_available(&mut lines)? == self.max_read {
            return Ok(lines);
        }

        match std::fs::metadata(&self.path) {
            // Renamed away and replaced, and the old file read to its end: switch. The
            // replacement is opened before the old handle is let go, so a replacement that
            // cannot be opened yet leaves everything as it was for the next poll.
            Ok(m) if m.ino() != self.inode => {
                let Ok(next) = File::open(&self.path) else {
                    self.drain_old(&mut lines);
                    return Ok(lines);
                };
                // A second rotation before the first one went quiet: that older file is done.
                self.retire_old(&mut lines);
                if let Some(file) = self.file.take() {
                    self.old = Some(Old { file, partial: std::mem::take(&mut self.partial), skipping: self.skipping, quiet: 0 });
                }
                self.attach(next, 0)?;
                let _ = self.read_available(&mut lines);
            }
            // Same file, shorter than what was read: copytruncate.
            Ok(m) if m.len() < self.offset => {
                self.partial.clear();
                self.skipping = false;
                self.offset = 0;
                if let Some(f) = self.file.as_mut() {
                    f.seek(SeekFrom::Start(0))?;
                }
                let _ = self.read_available(&mut lines);
            }
            // Unchanged, or the name is missing mid-rotation: keep the handle we have.
            _ => {}
        }
        self.drain_old(&mut lines);
        Ok(lines)
    }

    /// Whatever was appended to the rotated-away file since the last poll. Once it has been
    /// quiet for `OLD_QUIET_POLLS` polls the writer has moved on, and it is closed.
    fn drain_old(&mut self, lines: &mut Vec<String>) {
        let Some(old) = self.old.as_mut() else { return };
        match drain(&mut old.file, &mut old.partial, &mut old.skipping, self.max_read, self.max_line, lines) {
            Ok(0) | Err(_) => old.quiet += 1,
            Ok(_) => old.quiet = 0,
        }
        if old.quiet >= OLD_QUIET_POLLS {
            self.retire_old(lines);
        }
    }

    /// Closes the rotated-away file. A last line it never finished goes out as it is.
    fn retire_old(&mut self, lines: &mut Vec<String>) {
        if let Some(old) = self.old.take()
            && !old.partial.is_empty()
            && !old.skipping
        {
            lines.push(lossy(&old.partial));
        }
    }

    /// The inode and the offset of the end of the last complete line returned.
    pub fn position(&self) -> (u64, u64) {
        (self.inode, self.offset - self.partial.len() as u64)
    }

    fn open_current(&mut self) -> io::Result<()> {
        let f = File::open(&self.path)?;
        let meta = f.metadata()?;
        let mut resumed = false;
        let start = match self.saved.take() {
            Some((inode, offset)) if inode == meta.ino() && offset <= meta.len() => {
                resumed = true;
                offset
            }
            // The saved file was rotated away while we were stopped: this one is new.
            Some(_) => 0,
            None if self.opened_once || self.from_start => 0,
            None => meta.len(),
        };
        // Resuming where the previous run stopped inside a line too long to keep: the byte
        // before the offset is not a newline, so the rest of that line is skipped too.
        let mid_line = resumed && start > 0 && {
            let mut b = [0u8; 1];
            f.read_exact_at(&mut b, start - 1).is_ok() && b[0] != b'\n'
        };
        self.attach(f, start)?;
        self.skipping = mid_line;
        Ok(())
    }

    fn attach(&mut self, mut f: File, start: u64) -> io::Result<()> {
        let inode = f.metadata()?.ino();
        f.seek(SeekFrom::Start(start))?;
        self.file = Some(f);
        self.inode = inode;
        self.offset = start;
        self.partial.clear();
        self.skipping = false;
        self.opened_once = true;
        Ok(())
    }

    /// Reads up to `max_read` and returns how many bytes that was.
    fn read_available(&mut self, lines: &mut Vec<String>) -> io::Result<u64> {
        let Some(f) = self.file.as_mut() else { return Ok(0) };
        let n = drain(f, &mut self.partial, &mut self.skipping, self.max_read, self.max_line, lines)?;
        self.offset += n;
        Ok(n)
    }
}

/// Polls an old file gets with nothing new before it is closed: five seconds.
const OLD_QUIET_POLLS: u32 = 20;

struct Old {
    file: File,
    partial: Vec<u8>,
    skipping: bool,
    quiet: u32,
}

/// Reads up to `max_read` bytes from `f`, appends complete lines to `lines`, and keeps the
/// unfinished rest in `partial` — or drops it, setting `skipping`, once it passes `max_line`.
fn drain(f: &mut File, partial: &mut Vec<u8>, skipping: &mut bool, max_read: u64, max_line: usize, lines: &mut Vec<String>) -> io::Result<u64> {
    let mut buf = Vec::new();
    f.take(max_read).read_to_end(&mut buf)?;
    let n = buf.len() as u64;
    let mut rest = &buf[..];
    while let Some(nl) = rest.iter().position(|&b| b == b'\n') {
        let (line, after) = rest.split_at(nl);
        if *skipping {
            *skipping = false;
        } else {
            partial.extend_from_slice(line);
            if !partial.is_empty() {
                lines.push(lossy(&std::mem::take(partial)));
            }
        }
        rest = &after[1..];
    }
    if !*skipping {
        partial.extend_from_slice(rest);
        if partial.len() > max_line {
            // Thrown away, and counted as read: position() moves past it.
            partial.clear();
            *skipping = true;
        }
    }
    Ok(n)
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
        let mut t = Tailer::open(log.clone(), None, false).limits(64, 128);
        assert!(t.poll().unwrap().is_empty());
        append(&log, "new\n");
        assert_eq!(t.poll().unwrap(), ["new"]);
    }

    #[test]
    fn from_start_reads_what_is_already_there() {
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "one\ntwo\n");
        let mut t = Tailer::open(log, None, true).limits(64, 128);
        assert_eq!(t.poll().unwrap(), ["one", "two"]);
    }

    #[test]
    fn a_partial_last_line_waits_for_its_newline() {
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "");
        let mut t = Tailer::open(log.clone(), None, false).limits(64, 128);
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
        let mut t = Tailer::open(log.clone(), None, false).limits(64, 128);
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
        let mut t = Tailer::open(log.clone(), None, false).limits(64, 128);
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
        let mut t = Tailer::open(log.clone(), None, false).limits(64, 128);
        t.poll().unwrap();
        append(&log, "one\n");
        assert_eq!(t.poll().unwrap(), ["one"]);
        let saved = t.position();
        drop(t);
        append(&log, "two\n");
        let mut t = Tailer::open(log, Some(saved), false).limits(64, 128);
        assert_eq!(t.poll().unwrap(), ["two"]);
    }

    #[test]
    fn a_saved_inode_that_is_gone_means_the_file_rotated_while_stopped() {
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "rotated in\n");
        let mut t = Tailer::open(log, Some((u64::MAX, 5)), false).limits(64, 128);
        assert_eq!(t.poll().unwrap(), ["rotated in"]);
    }

    #[test]
    fn lines_written_to_the_old_file_after_the_switch_still_arrive() {
        // logrotate `create`: nginx keeps writing to access.log.1 until USR1 reaches it,
        // which can be several polls after the new file appeared.
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "");
        let mut t = Tailer::open(log.clone(), None, false).limits(64, 128);
        append(&log, "before\npar");
        fs::rename(&log, dir.join("access.log.1")).unwrap();
        append(&log, "new\n");
        let mut got = t.poll().unwrap();
        append(&dir.join("access.log.1"), "tial\nlate\n");
        for _ in 0..3 {
            got.extend(t.poll().unwrap());
        }
        got.sort();
        assert_eq!(got, ["before", "late", "new", "partial"]);
    }

    #[test]
    fn a_rotated_file_bigger_than_one_read_is_drained_before_the_switch() {
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "");
        let mut t = Tailer::open(log.clone(), None, false).limits(64, 128);
        let old: Vec<String> = (0..20).map(|n| format!("old-{n:02}")).collect();
        append(&log, &(old.join("\n") + "\n"));
        fs::rename(&log, dir.join("access.log.1")).unwrap();
        append(&log, "new\n");
        let mut got = Vec::new();
        for _ in 0..20 {
            got.extend(t.poll().unwrap());
        }
        let mut want = old.clone();
        want.push("new".into());
        assert_eq!(got, want);
    }

    #[test]
    fn a_line_with_no_newline_cannot_grow_without_bound() {
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "");
        let mut t = Tailer::open(log.clone(), None, false).limits(64, 128);
        for _ in 0..10 {
            append(&log, &"x".repeat(50));
            assert!(t.poll().unwrap().is_empty());
            assert!(t.partial.len() <= 128, "{}", t.partial.len());
        }
        append(&log, "tail-of-long\nok\n");
        assert_eq!(t.poll().unwrap(), ["ok"]);
        // What was thrown away counts as read, so a restart does not read it again.
        assert_eq!(t.position().1, fs::metadata(&log).unwrap().len());
    }

    #[test]
    fn resuming_inside_an_overlong_line_skips_the_rest_of_it() {
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "");
        let mut t = Tailer::open(log.clone(), None, false).limits(64, 128);
        append(&log, &"x".repeat(128 * 2));
        for _ in 0..10 {
            assert!(t.poll().unwrap().is_empty());
        }
        let saved = t.position();
        assert!(saved.1 > 0, "the dropped bytes count as read");
        drop(t);
        append(&log, "-rest-of-the-long-line\nok\n");
        let mut t = Tailer::open(log, Some(saved), false).limits(64, 128);
        let got: Vec<String> = (0..10).flat_map(|_| t.poll().unwrap()).collect();
        assert_eq!(got, ["ok"]);
    }

    #[test]
    fn a_replacement_that_cannot_be_opened_keeps_the_lines_already_read() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir();
        let log = dir.join("access.log");
        append(&log, "");
        let mut t = Tailer::open(log.clone(), None, false).limits(64, 128);
        append(&log, "before\n");
        fs::rename(&log, dir.join("access.log.1")).unwrap();
        append(&log, "new\n");
        fs::set_permissions(&log, fs::Permissions::from_mode(0o000)).unwrap();
        assert_eq!(t.poll().unwrap(), ["before"]);
        fs::set_permissions(&log, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(t.poll().unwrap(), ["new"]);
    }

    #[test]
    fn a_missing_file_is_an_error_until_it_appears() {
        let dir = tempdir();
        let log = dir.join("access.log");
        let mut t = Tailer::open(log.clone(), None, false).limits(64, 128);
        assert_eq!(t.poll().unwrap_err().kind(), io::ErrorKind::NotFound);
        append(&log, "first\n");
        // A file that appears after startup is new, so it is read from the top.
        assert_eq!(t.poll().unwrap(), ["first"]);
    }
}
