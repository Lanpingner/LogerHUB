//! One WebSocket connection to the gateway, pinned to one service and env.
//!
//! The gateway rejects a key by completing the upgrade and then closing with its own code
//! — 4401 unauthorised, 4403 forbidden, 4429 too many connections — so the reason is read
//! from the close frame that arrives instead of `hello`.

use std::io;
use std::net::TcpStream;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tungstenite::client::IntoClientRequest;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use crate::wire::{Entry, Hello};

const HELLO_WAIT: Duration = Duration::from_secs(10);
const ACK_WAIT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloseError {
    /// The gateway rejected the key itself. Nothing this key sends will be accepted.
    Fatal(String),
    /// The key is good but may not write this service and env (4403). Other services are
    /// unaffected, so only this one waits.
    Refused(String),
    /// Anything else: unreachable, too many connections, a dropped socket.
    Retry(String),
}

impl std::fmt::Display for CloseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CloseError::Fatal(s) | CloseError::Refused(s) | CloseError::Retry(s) => f.write_str(s),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Ack,
    Nack { retryable: bool, reason: String },
}

pub struct Connection {
    ws: WebSocket<MaybeTlsStream<TcpStream>>,
}

fn enc(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn explain_close(code: u16, reason: &str, service: &str, env: &str) -> CloseError {
    match code {
        4401 => CloseError::Fatal(format!(
            "the gateway rejected the API key (4401 unauthorised): it is malformed, unknown or revoked. {reason}"
        )),
        4403 => CloseError::Refused(format!(
            "the gateway refused this connection (4403 forbidden): the key's scope does not cover service \"{service}\" and env \"{env}\". {reason}"
        )),
        4429 => CloseError::Retry(format!("too many connections for this key (4429). {reason}")),
        other => CloseError::Retry(format!("the gateway closed the connection ({other}). {reason}")),
    }
}

const CONNECT_WAIT: Duration = Duration::from_secs(10);

/// The TCP connection, with a timeout on the connect and on every read and write of the
/// handshake that follows: `tungstenite::connect` has neither, and a gateway that accepts
/// and then says nothing would hold `ship` for ever.
fn connect_tcp(url: &str) -> io::Result<TcpStream> {
    let u = url::Url::parse(url).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
    let host = u.host_str().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "no host"))?;
    let port = u.port_or_known_default().unwrap_or(if u.scheme() == "wss" { 443 } else { 80 });
    let mut last = io::Error::new(io::ErrorKind::NotFound, "the host has no address");
    for addr in std::net::ToSocketAddrs::to_socket_addrs(&(host, port))? {
        match TcpStream::connect_timeout(&addr, CONNECT_WAIT) {
            Ok(s) => {
                s.set_read_timeout(Some(CONNECT_WAIT))?;
                s.set_write_timeout(Some(CONNECT_WAIT))?;
                s.set_nodelay(true)?;
                return Ok(s);
            }
            Err(e) => last = e,
        }
    }
    Err(last)
}

fn set_read_timeout(ws: &WebSocket<MaybeTlsStream<TcpStream>>, t: Duration) -> io::Result<()> {
    match ws.get_ref() {
        MaybeTlsStream::Plain(s) => s.set_read_timeout(Some(t)),
        MaybeTlsStream::Rustls(s) => s.sock.set_read_timeout(Some(t)),
        _ => Ok(()),
    }
}

fn is_timeout(e: &tungstenite::Error) -> bool {
    matches!(e, tungstenite::Error::Io(io) if matches!(io.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut))
}

impl Connection {
    pub fn open(url: &str, api_key: &str, service: &str, env: &str) -> Result<(Connection, Hello), CloseError> {
        // ring, chosen explicitly: rustls picks no provider of its own with the features
        // this crate enables, and the other one (aws-lc) needs cmake and a C toolchain.
        // rustls deprecates ring's provider for lacking post-quantum key exchange; that is
        // the price of the static build, stated here rather than silenced.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let full = format!("{url}?service={}&env={}", enc(service), enc(env));
        let mut req = full.as_str().into_client_request().map_err(|e| CloseError::Fatal(format!("bad url {url}: {e}")))?;
        let auth = format!("Bearer {api_key}").parse().map_err(|_| CloseError::Fatal("the API key is not a valid header value".into()))?;
        req.headers_mut().insert("Authorization", auth);
        let stream = connect_tcp(url).map_err(|e| CloseError::Retry(format!("cannot connect to {url}: {e}")))?;
        let (ws, _) = tungstenite::client_tls(req, stream).map_err(|e| CloseError::Retry(format!("cannot connect to {url}: {e}")))?;
        let mut conn = Connection { ws };
        set_read_timeout(&conn.ws, Duration::from_secs(1)).map_err(|e| CloseError::Retry(e.to_string()))?;
        let deadline = Instant::now() + HELLO_WAIT;
        loop {
            match conn.ws.read() {
                Ok(Message::Text(t)) => {
                    let v: Value = serde_json::from_str(&t).unwrap_or(Value::Null);
                    if v["t"] == "hello" {
                        let n = |k: &str, d: usize| v[k].as_u64().map_or(d, |x| x as usize);
                        let hello = Hello {
                            max_entries_per_batch: n("maxEntriesPerBatch", Hello::DEFAULT.max_entries_per_batch),
                            max_batch_bytes: n("maxBatchBytes", Hello::DEFAULT.max_batch_bytes),
                            ack_window: n("ackWindow", Hello::DEFAULT.ack_window),
                        };
                        return Ok((conn, hello));
                    }
                }
                Ok(Message::Close(frame)) => {
                    let (code, reason) = frame.map(|f| (u16::from(f.code), f.reason.to_string())).unwrap_or((1005, String::new()));
                    return Err(explain_close(code, &reason, service, env));
                }
                Ok(_) => {}
                Err(e) if is_timeout(&e) => {}
                Err(e) => return Err(CloseError::Retry(format!("the connection failed before hello: {e}"))),
            }
            if Instant::now() > deadline {
                return Err(CloseError::Retry("the gateway did not send hello".into()));
            }
        }
    }

    /// Sends one batch and waits for its ack or nack. Pings are answered while waiting.
    pub fn send_batch(&mut self, id: &str, entries: &[Entry], dropped: u64) -> io::Result<Outcome> {
        let mut frame = json!({ "t": "batch", "id": id, "entries": entries });
        if dropped > 0 {
            frame["droppedSinceLast"] = dropped.into();
        }
        self.ws.send(Message::text(frame.to_string())).map_err(io::Error::other)?;
        let deadline = Instant::now() + ACK_WAIT;
        loop {
            match self.ws.read() {
                Ok(Message::Text(t)) => {
                    let v: Value = serde_json::from_str(&t).unwrap_or(Value::Null);
                    if v["id"] != id {
                        continue;
                    }
                    match v["t"].as_str() {
                        Some("ack") => return Ok(Outcome::Ack),
                        Some("nack") => {
                            return Ok(Outcome::Nack {
                                retryable: v["retryable"].as_bool().unwrap_or(true),
                                reason: v["reason"].as_str().unwrap_or("").to_string(),
                            });
                        }
                        _ => {}
                    }
                }
                Ok(Message::Close(_)) => return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "the gateway closed the connection")),
                Ok(_) => {}
                Err(e) if is_timeout(&e) => {
                    // Lets a queued pong go out while we wait.
                    let _ = self.ws.flush();
                }
                Err(e) => return Err(io::Error::other(e)),
            }
            if Instant::now() > deadline {
                return Err(io::Error::new(io::ErrorKind::TimedOut, "no ack within 30 seconds"));
            }
        }
    }

    pub fn close(mut self) {
        let _ = self.ws.close(None);
        let _ = self.ws.flush();
    }
}
