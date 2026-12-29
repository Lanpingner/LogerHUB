//! `sink`: one thread per source, each writing its own spool files. And `pipe`, the same
//! for one source fed on stdin.

use std::io::{self, BufRead};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixDatagram;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::config::{Input, SinkConfig, Source};
use crate::parse::{ParseCtx, parse_line, strip_syslog};
use crate::spool::SpoolWriter;
use crate::state::State;
use crate::tail::Tailer;
use crate::wire::SpoolLine;

const POLL: Duration = Duration::from_millis(250);
/// A datagram is one line; nginx's own limit for one is well under this.
const MAX_DATAGRAM: usize = 64 * 1024;

/// One state file shared by every file source, saved by whichever moved.
static STATE: Mutex<Option<State>> = Mutex::new(None);

/// Reports a failing source at most once a minute, so a missing file is visible in the
/// journal without filling it.
struct Complaints {
    name: String,
    last: Option<Instant>,
}

impl Complaints {
    fn new(name: &str) -> Self {
        Complaints { name: name.to_string(), last: None }
    }
    fn report(&mut self, what: &str, e: &dyn std::fmt::Display) {
        if self.last.is_none_or(|t| t.elapsed() >= Duration::from_secs(60)) {
            eprintln!("logerhub-agent: source \"{}\": {what}: {e}", self.name);
            self.last = Some(Instant::now());
        }
    }
}

struct Writer {
    spool: SpoolWriter,
    src: Source,
    env: String,
    ctx: ParseCtx,
}

impl Writer {
    fn new(cfg: &SinkConfig, src: Source, ctx: ParseCtx) -> io::Result<Self> {
        Ok(Writer { spool: SpoolWriter::new(&cfg.spool)?, src, env: cfg.env.clone(), ctx })
    }

    fn line(&mut self, raw: &str) {
        if let Some(entry) = parse_line(self.src.kind, self.src.format, raw, &self.ctx) {
            self.spool.push(SpoolLine { service: self.src.service.clone(), env: self.env.clone(), entry });
        }
    }
}

/// Starts the thread for one source; `None` for a pipe source, which Apache runs, or for
/// one whose spool cannot even be created (reported).
pub fn spawn_source(src: Source, cfg: Arc<SinkConfig>, ctx: ParseCtx, from_start: bool, stop: Arc<AtomicBool>) -> Option<JoinHandle<()>> {
    if src.input == Input::Pipe {
        return None;
    }
    let mut writer = match Writer::new(&cfg, src.clone(), ctx) {
        Ok(w) => w,
        Err(e) => {
            Complaints::new(&src.name).report("cannot open the spool", &e);
            return None;
        }
    };
    let name = format!("source-{}", src.name);
    let handle = std::thread::Builder::new().name(name).spawn(move || match src.input.clone() {
        Input::File { path } => run_file(&path, &cfg.state, &mut writer, from_start, &stop),
        Input::Syslog { socket } => run_syslog(&socket, &mut writer, &stop),
        Input::Pipe => {}
    });
    handle.ok()
}

fn run_file(path: &Path, state_path: &Path, w: &mut Writer, from_start: bool, stop: &AtomicBool) {
    let saved = {
        let mut st = STATE.lock().unwrap_or_else(|p| p.into_inner());
        st.get_or_insert_with(|| State::load(state_path)).get(path)
    };
    let mut tailer = Tailer::open(path.to_path_buf(), saved, from_start);
    let mut complaints = Complaints::new(&w.src.name);
    let mut committed = saved;
    loop {
        let stopping = stop.load(Ordering::Relaxed);
        match tailer.poll() {
            Ok(lines) => lines.iter().for_each(|l| w.line(l)),
            Err(e) => complaints.report(&format!("cannot read {}", path.display()), &e),
        }
        let flushed = if stopping { w.spool.flush() } else { w.spool.flush_if_due() };
        if let Err(e) = &flushed {
            complaints.report("cannot write the spool", e);
        }
        // The offset moves only once everything read up to it is on disk in the spool.
        let position = tailer.position();
        if w.spool.pending() == 0 && Some(position) != committed && position != (0, 0) {
            let mut st = STATE.lock().unwrap_or_else(|p| p.into_inner());
            let st = st.get_or_insert_with(|| State::load(state_path));
            st.set(path, position.0, position.1);
            match st.save(state_path) {
                Ok(()) => committed = Some(position),
                Err(e) => complaints.report("cannot save the state", &e),
            }
        }
        if stopping {
            return;
        }
        std::thread::sleep(POLL);
    }
}

fn bind(socket: &Path) -> io::Result<UnixDatagram> {
    if let Some(dir) = socket.parent() {
        std::fs::create_dir_all(dir)?;
    }
    // A socket file left by a previous run would make bind fail. Only a socket is removed:
    // a regular file at that path is a mistake in the config, not ours to delete.
    if std::fs::symlink_metadata(socket).is_ok_and(|m| {
        use std::os::unix::fs::FileTypeExt;
        m.file_type().is_socket()
    }) {
        std::fs::remove_file(socket)?;
    }
    let s = UnixDatagram::bind(socket)?;
    std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o660))?;
    s.set_read_timeout(Some(POLL))?;
    Ok(s)
}

fn run_syslog(socket: &Path, w: &mut Writer, stop: &AtomicBool) {
    let mut complaints = Complaints::new(&w.src.name);
    let mut sock = None;
    let mut buf = vec![0u8; MAX_DATAGRAM];
    loop {
        if stop.load(Ordering::Relaxed) {
            if let Err(e) = w.spool.flush() {
                complaints.report("cannot write the spool", &e);
            }
            if sock.is_some() {
                let _ = std::fs::remove_file(socket);
            }
            return;
        }
        if sock.is_none() {
            match bind(socket) {
                Ok(s) => sock = Some(s),
                Err(e) => {
                    complaints.report(&format!("cannot listen on {}", socket.display()), &e);
                    std::thread::sleep(POLL);
                    continue;
                }
            }
        }
        if let Some(s) = &sock {
            match s.recv(&mut buf) {
                Ok(n) => {
                    let text = String::from_utf8_lossy(&buf[..n]);
                    w.line(strip_syslog(text.trim_end_matches(['\n', '\r'])));
                }
                Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {}
                Err(e) => complaints.report("cannot receive", &e),
            }
        }
        if let Err(e) = w.spool.flush_if_due() {
            complaints.report("cannot write the spool", &e);
        }
    }
}

/// `logerhub-agent pipe`: one source, its lines on stdin, until stdin closes. Lines are
/// read on their own thread so the one-second flush still happens while Apache is quiet.
pub fn run_pipe(cfg: &SinkConfig, source: &str, input: impl BufRead + Send + 'static) -> io::Result<()> {
    let src = cfg
        .source(source)
        .cloned()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("no source named \"{source}\" in the config")))?;
    let mut w = Writer::new(cfg, src, ParseCtx { local_offset: local_offset(), attempts: false })?;
    let (tx, rx) = mpsc::sync_channel::<String>(1024);
    std::thread::spawn(move || {
        for line in input.lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                return;
            }
        }
    });
    loop {
        match rx.recv_timeout(POLL) {
            Ok(line) => w.line(&line),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
        if let Err(e) = w.spool.flush_if_due() {
            eprintln!("logerhub-agent pipe: cannot write the spool: {e}");
        }
    }
    w.spool.flush()?;
    Ok(())
}

/// The host's UTC offset. Read before any thread starts: `time` refuses to read it once a
/// process has several, because the libc call behind it is not thread-safe.
pub fn local_offset() -> time::UtcOffset {
    time::UtcOffset::current_local_offset().unwrap_or(time::UtcOffset::UTC)
}

/// `logerhub-agent sink`: every non-pipe source, until SIGTERM or SIGINT.
pub fn run_sink(cfg: SinkConfig, from_start: bool) -> io::Result<()> {
    let ctx_offset = local_offset();
    let stop = Arc::new(AtomicBool::new(false));
    signal_hook::flag::register(signal_hook::consts::SIGTERM, stop.clone())?;
    signal_hook::flag::register(signal_hook::consts::SIGINT, stop.clone())?;
    let cfg = Arc::new(cfg);
    let handles: Vec<_> = cfg
        .sources
        .iter()
        .filter_map(|s| {
            let ctx = ParseCtx { local_offset: ctx_offset, attempts: s.attempts };
            spawn_source(s.clone(), cfg.clone(), ctx, from_start, stop.clone())
        })
        .collect();
    if handles.is_empty() {
        eprintln!("logerhub-agent sink: no source to run (pipe sources are started by Apache)");
    }
    for h in handles {
        let _ = h.join();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Input;
    use crate::parse::{Format, SourceKind};
    use crate::spool;
    use crate::tail::tests::tempdir;
    use std::os::unix::net::UnixDatagram;
    use std::path::Path;
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};

    const LINE: &str = r#"203.0.113.7 - - [29/Dec/2026:10:01:02 +0000] "GET /a HTTP/1.1" 200 5 "-" "curl""#;

    fn cfg(dir: &Path, sources: Vec<Source>) -> SinkConfig {
        SinkConfig { spool: dir.join("spool"), state: dir.join("state.json"), env: "prod".into(), sources }
    }

    fn source(name: &str, input: Input) -> Source {
        Source { name: name.into(), kind: SourceKind::Nginx, input, service: format!("edge-{name}"), format: Format::Combined, attempts: false }
    }

    fn spooled(dir: &Path) -> Vec<crate::wire::SpoolLine> {
        spool::oldest(dir, 1000).unwrap_or_default().iter().flat_map(|p| spool::read(p).unwrap().lines).collect()
    }

    fn wait_for(dir: &Path, n: usize) -> Vec<crate::wire::SpoolLine> {
        let until = Instant::now() + Duration::from_secs(3);
        loop {
            let got = spooled(dir);
            if got.len() >= n || Instant::now() > until {
                return got;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn pipe_writes_what_it_reads_under_the_sources_service() {
        let dir = tempdir();
        let c = cfg(&dir, vec![source("apache", Input::Pipe)]);
        run_pipe(&c, "apache", io::Cursor::new(format!("{LINE}\n{LINE}\n"))).unwrap();
        let files = spool::oldest(&c.spool, 10).unwrap();
        assert_eq!(files.len(), 1);
        let lines = spool::read(&files[0]).unwrap().lines;
        assert_eq!(lines.len(), 2);
        assert!(lines.iter().all(|l| l.service == "edge-apache" && l.env == "prod" && l.entry.kind.as_deref() == Some("proxy")));
    }

    #[test]
    fn pipe_refuses_a_source_that_is_not_configured() {
        let dir = tempdir();
        let c = cfg(&dir, vec![]);
        assert!(run_pipe(&c, "nope", io::Cursor::new(String::new())).is_err());
    }

    #[test]
    fn a_file_source_and_a_syslog_source_both_reach_the_spool() {
        let dir = tempdir();
        let log = dir.join("access.log");
        std::fs::write(&log, "").unwrap();
        let sock = dir.join("syslog.sock");
        let c = Arc::new(cfg(&dir, vec![source("file", Input::File { path: log.clone() }), source("sys", Input::Syslog { socket: sock.clone() })]));
        let stop = Arc::new(AtomicBool::new(false));
        let handles: Vec<_> = c.sources.iter().filter_map(|s| spawn_source(s.clone(), c.clone(), ParseCtx::default(), false, stop.clone())).collect();
        assert_eq!(handles.len(), 2);
        std::thread::sleep(Duration::from_millis(300));
        std::fs::write(&log, format!("{LINE}\n")).unwrap();
        UnixDatagram::unbound().unwrap().send_to(format!("<190>Dec 29 10:01:02 web-01 nginx: {LINE}").as_bytes(), &sock).unwrap();
        let got = wait_for(&c.spool, 2);
        stop.store(true, Ordering::Relaxed);
        for h in handles {
            h.join().unwrap();
        }
        let mut services: Vec<_> = got.iter().map(|l| l.service.as_str()).collect();
        services.sort();
        assert_eq!(services, ["edge-file", "edge-sys"]);
        assert!(got.iter().all(|l| l.entry.kind.as_deref() == Some("proxy")));
        // The offset was saved once the line was in the spool.
        assert!(std::fs::read_to_string(&c.state).unwrap().contains("access.log"));
        assert!(!sock.exists(), "the socket is removed on shutdown");
    }

    #[test]
    fn a_missing_file_does_not_stop_another_source() {
        let dir = tempdir();
        let sock = dir.join("syslog.sock");
        let c = Arc::new(cfg(&dir, vec![source("gone", Input::File { path: dir.join("nope.log") }), source("sys", Input::Syslog { socket: sock.clone() })]));
        let stop = Arc::new(AtomicBool::new(false));
        let handles: Vec<_> = c.sources.iter().filter_map(|s| spawn_source(s.clone(), c.clone(), ParseCtx::default(), false, stop.clone())).collect();
        std::thread::sleep(Duration::from_millis(300));
        UnixDatagram::unbound().unwrap().send_to(LINE.as_bytes(), &sock).unwrap();
        let got = wait_for(&c.spool, 1);
        stop.store(true, Ordering::Relaxed);
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].service, "edge-sys");
    }

    #[test]
    fn a_pipe_source_gets_no_thread_in_sink() {
        let dir = tempdir();
        let c = Arc::new(cfg(&dir, vec![source("apache", Input::Pipe)]));
        assert!(spawn_source(c.sources[0].clone(), c.clone(), ParseCtx::default(), false, Arc::new(AtomicBool::new(true))).is_none());
    }
}
