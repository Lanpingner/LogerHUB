//! Where each tailed file was read up to, so a restart neither re-ships nor skips.

use std::collections::BTreeMap;
use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct State {
    files: BTreeMap<String, Position>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct Position {
    inode: u64,
    offset: u64,
}

impl State {
    /// A missing or unreadable file is an empty state: every source then starts as on a
    /// first run, at the end, which loses nothing already shipped and re-ships nothing.
    pub fn load(path: &Path) -> State {
        std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    pub fn get(&self, file: &Path) -> Option<(u64, u64)> {
        self.files.get(&file.to_string_lossy().into_owned()).map(|p| (p.inode, p.offset))
    }

    pub fn set(&mut self, file: &Path, inode: u64, offset: u64) {
        self.files.insert(file.to_string_lossy().into_owned(), Position { inode, offset });
    }

    /// Temp file and rename, so a crash mid-save leaves the previous state, not half of one.
    pub fn save(&self, path: &Path) -> io::Result<()> {
        if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        let mut f = std::fs::File::create(&tmp)?;
        io::Write::write_all(&mut f, &serde_json::to_vec_pretty(self).map_err(io::Error::other)?)?;
        // Synced before the rename: after a power loss an empty state would read as a first
        // run, start at the end of every file, and skip what was appended while stopped.
        f.sync_all()?;
        std::fs::rename(&tmp, path)?;
        if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::File::open(dir)?.sync_all()?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tail::tests::tempdir;

    #[test]
    fn round_trips_through_a_file() {
        let dir = tempdir();
        let mut s = State::default();
        s.set(Path::new("/var/log/nginx/access.log"), 42, 1000);
        s.save(&dir.join("state.json")).unwrap();
        let back = State::load(&dir.join("state.json"));
        assert_eq!(back.get(Path::new("/var/log/nginx/access.log")), Some((42, 1000)));
        assert_eq!(back.get(Path::new("/other")), None);
    }

    #[test]
    fn a_missing_or_corrupt_file_is_an_empty_state() {
        let dir = tempdir();
        assert_eq!(State::load(&dir.join("nope.json")), State::default());
        std::fs::write(dir.join("bad.json"), "{nope").unwrap();
        assert_eq!(State::load(&dir.join("bad.json")), State::default());
    }
}
