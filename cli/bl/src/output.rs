mod discovery;

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use socket2::{Domain, SockAddr, Socket, Type};
use std::collections::HashMap;
use std::env;
use std::fmt;
use std::io::{self, BufRead, BufReader, IsTerminal, Read, Write};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

#[derive(Default)]
pub struct View {
    pub json: bool,
    pub tier: Option<String>,
    pub path: Vec<String>,
}

pub fn terminal_width() -> usize {
    let mut size = libc::winsize {
        ws_row: 0,
        ws_col: 0,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // TIOCGWINSZ takes a writable winsize for the lifetime of the call.
    let status = unsafe { libc::ioctl(io::stdout().as_raw_fd(), libc::TIOCGWINSZ, &mut size) };
    if status == -1 || size.ws_col == 0 {
        80
    } else {
        usize::from(size.ws_col)
    }
}

fn connect(path: &Path) -> io::Result<UnixStream> {
    let address = SockAddr::unix(path)?;
    let socket = Socket::new(Domain::UNIX, Type::STREAM, None)?;
    socket.connect_timeout(&address, Duration::from_secs(1))?;
    Ok(UnixStream::from(OwnedFd::from(socket)))
}

/// Send an already serialized request, including its closing newline, unchanged.
pub fn relay(socket: &Path, request: &[u8], request_id: &str, view: &View) -> Result<()> {
    let mut conn = connect(socket).context("Botlake is unreachable; run botlake start")?;
    conn.write_all(request).context("send request")?;

    let mut reader = BufReader::new(conn);
    let mut stdout = io::stdout().lock();
    let mut line = Vec::new();
    let mut stream = false;

    loop {
        line.clear();
        let len = reader
            .by_ref()
            .take(MAX_FRAME_BYTES as u64)
            .read_until(b'\n', &mut line)
            .context("read response")?;
        if len == 0 {
            bail!("response ended without a terminal frame");
        }
        if line.last() == Some(&b'\n') {
            line.pop();
        } else if len == MAX_FRAME_BYTES {
            bail!("response frame exceeds the 16 MiB line limit");
        }
        if line.last() == Some(&b'\r') {
            line.pop();
        }

        let frame = parse_frame(&line)?;
        if stream {
            // Only a done frame for this request is control data. All other
            // JSON values are stream items and must be relayed verbatim.
            if let Some(frame) = frame
                && frame.flag("done") == Some(true)
                && frame.get("request_id").and_then(decode_string).as_deref() == Some(request_id)
            {
                return match frame.flag("success") {
                    Some(true) => Ok(()),
                    Some(false) => remote_failure(frame.get("error")),
                    None => bail!("terminal frame lacks a boolean success field"),
                };
            }
            stdout.write_all(&line)?;
            stdout.write_all(b"\n")?;
            stdout.flush()?;
            continue;
        }

        let frame = frame.context("response frame is not a JSON object")?;
        if frame.flag("stream") == Some(true) {
            stream = true;
            continue;
        }

        return match frame.flag("ok") {
            Some(false) => remote_failure(frame.get("error")),
            Some(true) => {
                let content_type = frame
                    .get("content_type")
                    .map(|raw| serde_json::from_str::<Option<String>>(raw.get()))
                    .transpose()
                    .context("invalid result content type")?
                    .flatten();
                let result = frame
                    .get("result")
                    .context("malformed result: missing result")?;
                render_result(&mut stdout, result, content_type.as_deref(), view)?;
                stdout.flush()?;
                Ok(())
            }
            None => bail!("response frame lacks a boolean ok field"),
        };
    }
}

struct Frame<'a>(HashMap<String, &'a RawValue>);

impl<'a> Frame<'a> {
    fn get(&self, name: &str) -> Option<&'a RawValue> {
        self.0.get(name).copied()
    }

    fn flag(&self, name: &str) -> Option<bool> {
        match self.get(name)?.get() {
            "true" => Some(true),
            "false" => Some(false),
            _ => None,
        }
    }
}

fn parse_frame(line: &[u8]) -> Result<Option<Frame<'_>>> {
    let first = line
        .iter()
        .copied()
        .find(|byte| !matches!(byte, b' ' | b'\n' | b'\r' | b'\t'));
    if first == Some(b'{') {
        let fields = serde_json::from_slice(line).context("malformed JSON response")?;
        Ok(Some(Frame(fields)))
    } else {
        let _: &RawValue = serde_json::from_slice(line).context("malformed JSON response")?;
        Ok(None)
    }
}

fn decode_string(raw: &RawValue) -> Option<String> {
    serde_json::from_str(raw.get()).ok()
}

#[derive(Debug)]
struct RemoteError(Box<RawValue>);

impl fmt::Display for RemoteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0.get())
    }
}

impl std::error::Error for RemoteError {}

fn remote_failure(raw: Option<&RawValue>) -> Result<()> {
    Err(RemoteError(raw.context("missing remote error")?.to_owned()).into())
}

pub fn failure(error: &anyhow::Error, json: bool) {
    let raw = if let Some(remote) = error.downcast_ref::<RemoteError>() {
        &remote.0
    } else {
        &serde_json::value::to_raw_value(&json!({
            "code": "cli", "details": null, "message": format!("{error:#}"), "type": "local",
        }))
        .expect("local error is JSON serializable")
    };
    // Already exiting with failure, even if stderr itself isn't writable.
    let _ = render_error(raw, json);
}

#[derive(Deserialize)]
struct ErrorFields<'a> {
    code: Option<String>,
    message: Option<String>,
    #[serde(borrow)]
    details: Option<&'a RawValue>,
}

fn render_error(raw: &RawValue, force_json: bool) -> io::Result<()> {
    let mode = env::var_os("BL_ERROR_FORMAT").unwrap_or_default();
    let mut stderr = io::stderr().lock();
    if force_json || mode == "json" {
        return writeln!(stderr, "{}", raw.get());
    }
    let Ok(fields) = serde_json::from_str::<ErrorFields>(raw.get()) else {
        return writeln!(stderr, "{}", raw.get());
    };

    let is_tty = stderr.is_terminal();
    let pretty = mode == "pretty" || (mode.is_empty() && is_tty);
    let code = fields.code.unwrap_or_default();
    let prefix = if code.is_empty() {
        "error".to_owned()
    } else {
        format!("error [{code}]")
    };
    if pretty && is_tty && env::var_os("NO_COLOR").is_none() {
        write!(stderr, "\x1b[1;31m{prefix}\x1b[0m")?;
    } else {
        write!(stderr, "{prefix}")?;
    }
    writeln!(stderr, ": {}", fields.message.unwrap_or_default())?;
    if let Some(details) = fields.details {
        if pretty && let Ok(details) = pretty_json(details) {
            for line in details.lines() {
                writeln!(stderr, "  {line}")?;
            }
        } else {
            writeln!(stderr, "{}", details.get())?;
        }
    }
    Ok(())
}

fn render_result(
    stdout: &mut io::StdoutLock<'_>,
    raw: &RawValue,
    content_type: Option<&str>,
    view: &View,
) -> Result<()> {
    let text = match content_type {
        Some("text/plain") => true,
        None | Some("") => false,
        Some(kind) => bail!("unsupported result content type: {kind}"),
    };
    if text && !view.json {
        let text = decode_string(raw).context("text result is not a string")?;
        writeln!(stdout, "{text}")?;
    } else if view.json || view.tier.as_deref() == Some("schema") || !stdout.is_terminal() {
        writeln!(stdout, "{}", raw.get())?;
    } else if let Some(tier) = &view.tier {
        discovery::render(stdout, raw, tier, &view.path)?;
    } else if let Some(text) = decode_string(raw) {
        writeln!(stdout, "{text}")?;
    } else {
        writeln!(stdout, "{}", pretty_json(raw)?)?;
    }
    Ok(())
}

fn pretty_json(raw: &RawValue) -> serde_json::Result<String> {
    let value: Value = serde_json::from_str(raw.get())?;
    serde_json::to_string_pretty(&value)
}
