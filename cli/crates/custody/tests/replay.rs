//! Replays `scripts/parity/custody.ts` against the ledger on real processes
//! and compares every frame with the Go trace in
//! `cli/botlake/test/vectors/custody/go.json`, after the same placeholder
//! normalisation the parity tool applies.
#![cfg(any(target_os = "macos", target_os = "linux"))]

use botlake_custody::ledger::{Custody, Env, Reply, SystemClock};
use botlake_custody::platform::Native;
use futures_executor::{ThreadPool, block_on};
use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

const OWNER: &str = "parity-owner";
const PARKED: &[&str] = &[
    "/bin/sh",
    "-c",
    "printf \"diagnostic\\n\" >&2; printf \"ready\\n\"; exec /bin/sleep 30",
];
const IGNORES_TERM: &[&str] = &[
    "/bin/sh",
    "-c",
    "trap '' TERM\nprintf 'ignoring TERM\\n' >&2\nprintf 'ready\\n'\nexec /bin/sleep 30",
];
const WITH_GRANDCHILD: &str = "(\n  trap '' TERM\n  printf 'grandchild ready\\n' >&2\n  exec /bin/sleep 30\n) &\nprintf '%s\\n' \"$!\" > \"$1\"\nprintf 'ready\\n'\nexec /bin/sleep 30";
const STOPS_ON_TERM: &str = "/bin/sleep 30 &\nsleeper=$!\ntrap 'wait \"$sleeper\" 2>/dev/null; printf \"received TERM\\n\"; exit 37' TERM\nprintf '%s\\n' \"$$\" > \"$1\"\nprintf 'ready\\n'\nwait \"$sleeper\" 2>/dev/null";
const WAITS_FOR_RELEASE: &str = "printf 'ready\\n'\ni=0\nwhile [ ! -f \"$1\" ]; do\n  i=$((i + 1))\n  [ \"$i\" -lt 150 ] || exit 97\n  /bin/sleep 0.1\ndone\nprintf 'finished\\n'\nprintf 'retained diagnostic\\n' >&2\nexit 143";

struct Replay {
    _dir: tempfile::TempDir,
    root: String,
    store: String,
    workspace: PathBuf,
    custody: Custody<Native>,
    env: Env,
    handles: Vec<String>,
    trace: Vec<Value>,
}

impl Replay {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let workspace = root.join("custody");
        fs::create_dir(&workspace).unwrap();
        let store = root.join("botlake/processes/workspace-hash");
        let pool = ThreadPool::builder().pool_size(1).create().unwrap();
        let custody = Custody::new(
            &store,
            Native::new().unwrap(),
            Arc::new(SystemClock),
            Arc::new(pool),
        )
        .unwrap();
        let trace = serde_json::from_str(include_str!(
            "../../../botlake/test/vectors/custody/go.json"
        ))
        .unwrap();
        Self {
            root: root.to_str().unwrap().into(),
            store: store.to_str().unwrap().into(),
            _dir: dir,
            workspace,
            custody,
            env: std::env::vars_os().collect(),
            handles: Vec::new(),
            trace,
        }
    }

    /// One wire frame as Go's daemon writes it, with placeholders.
    fn wire(&mut self, operation: &str, payload: Value) -> String {
        let frame = self.raw(operation, payload);
        self.normalise(frame)
    }

    /// A frame the Go trace does not record, so it takes no placeholder.
    fn raw(&mut self, operation: &str, payload: Value) -> String {
        let reply = self
            .custody
            .request(operation, payload.to_string().as_bytes(), &self.env);
        let result = match reply {
            Reply::Ready(result) => result,
            Reply::Later(pending) => block_on(pending),
        };
        let frame = match result {
            Ok(bytes) => format!(
                r#"{{"ok":true,"result":{}}}"#,
                String::from_utf8(bytes).unwrap()
            ),
            Err(error) => format!(
                r#"{{"ok":false,"error":{{"code":"botlake","message":{},"type":"error"}}}}"#,
                Value::String(error.message)
            ),
        };
        frame + "\n"
    }

    fn normalise(&mut self, frame: String) -> String {
        let mut frame = frame
            .replace(
                &self.store,
                "@parity:root/botlake/processes/@parity:workspace-hash-1",
            )
            .replace(&self.root, "@parity:root");
        while let Some(at) = frame.find("process-") {
            let handle = frame[at..at + 40].to_owned();
            assert!(
                handle[8..].bytes().all(|b| b.is_ascii_hexdigit()),
                "{frame}"
            );
            if !self.handles.contains(&handle) {
                self.handles.push(handle.clone());
            }
            let n = self.handles.iter().position(|h| *h == handle).unwrap() + 1;
            frame = frame.replace(&handle, &format!("@parity:handle-{n}"));
        }
        frame
    }

    fn handle(&self, frame: &str) -> String {
        let n: usize = frame
            .split("@parity:handle-")
            .nth(1)
            .and_then(|rest| rest.split('"').next())
            .and_then(|n| n.parse().ok())
            .unwrap();
        self.handles[n - 1].clone()
    }

    fn spec(&self, argv: &[&str], env: Option<Value>) -> Value {
        let mut spec = json!({ "argv": argv, "cwd": self.workspace });
        if let Some(env) = env {
            spec["env"] = env;
        }
        spec
    }

    fn launch(&mut self, key: &str, argv: &[&str], env: Option<Value>) -> String {
        let spec = self.spec(argv, env);
        self.wire(
            "process.launch",
            json!({ "owner": OWNER, "key": key, "launch_spec": spec }),
        )
    }

    fn get(&mut self, handle: &str) -> String {
        self.wire("process.get", json!({ "handle": handle }))
    }

    fn cancel(&mut self, handle: &str, owner: &str) -> String {
        self.wire(
            "process.cancel",
            json!({ "owner": owner, "handle": handle }),
        )
    }

    fn until_phase(&mut self, handle: &str, phase: &str) -> String {
        eventually(|| {
            let frame = self.get(handle);
            frame
                .contains(&format!(r#""phase":"{phase}""#))
                .then_some(frame)
        })
    }

    /// Launch and wait for `running` and the stdout readiness marker.
    fn running(
        &mut self,
        key: &str,
        argv: &[&str],
        env: Option<Value>,
    ) -> (String, String, String) {
        let launch = self.launch(key, argv, env);
        let handle = self.handle(&launch);
        let before = self.until_phase(&handle, "running");
        let stdout = self.output_path(&handle, "stdout");
        eventually(|| (fs::read_to_string(&stdout).ok()? == "ready\n").then_some(()));
        (launch, before, handle)
    }

    fn output_path(&self, handle: &str, stream: &str) -> PathBuf {
        Path::new(&self.store)
            .join(handle)
            .join(format!("{stream}.log"))
    }

    fn output(&self, handle: &str) -> Value {
        let read = |stream| fs::read_to_string(self.output_path(handle, stream)).unwrap();
        json!({ "stdout": read("stdout"), "stderr": read("stderr") })
    }

    fn expect(&self, case: &str, observed: &[(&str, Value)]) {
        let expected = &self
            .trace
            .iter()
            .find(|entry| entry["case"] == case)
            .unwrap_or_else(|| panic!("no Go trace for {case}"))["observation"];
        for (field, value) in observed {
            assert_eq!(value, &expected[field], "{case}/{field}");
        }
    }
}

fn eventually<T>(mut probe: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(value) = probe() {
            return value;
        }
        assert!(Instant::now() < deadline, "timed out");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn presence(pid: i32) -> Value {
    let alive = unsafe { libc::kill(pid, 0) } == 0;
    json!(if alive { "present" } else { "ESRCH" })
}

fn frame(text: String) -> Value {
    Value::String(text)
}

/// The Bun side of a recorded divergence, after checking the record's Go side.
fn divergence(case: &str, field: &str) -> Value {
    let divergences: Vec<Value> =
        serde_json::from_str(include_str!("../../../botlake/parity/divergences.json")).unwrap();
    divergences
        .into_iter()
        .find(|d| d["case"] == format!("custody/{case}") && d["field"] == field)
        .unwrap_or_else(|| panic!("no divergence recorded for {case}{field}"))
}

fn sh(script: &str, arg: &Path) -> Vec<String> {
    ["/bin/sh", "-c", script, "sh", arg.to_str().unwrap()]
        .map(String::from)
        .to_vec()
}

#[test]
fn replays_the_go_custody_traces() {
    let mut r = Replay::new();

    let (launch, before, handle) = r.running("graceful", PARKED, None);
    let cancel = r.cancel(&handle, OWNER);
    let repeat = r.cancel(&handle, OWNER);
    r.expect(
        "graceful-stop",
        &[
            ("launch", frame(launch)),
            ("before", frame(before)),
            ("cancel", frame(cancel)),
            ("repeatCancel", frame(repeat)),
            ("output", r.output(&handle)),
        ],
    );

    let (launch, before, handle) = r.running("forced", IGNORES_TERM, None);
    let cancel = r.cancel(&handle, OWNER);
    r.expect(
        "forced-stop",
        &[
            ("launch", frame(launch)),
            ("before", frame(before)),
            ("cancel", frame(cancel)),
            ("output", r.output(&handle)),
        ],
    );

    let pid_file = Path::new(&r.root).join("grandchild.pid");
    let argv = sh(WITH_GRANDCHILD, &pid_file);
    let argv: Vec<_> = argv.iter().map(String::as_str).collect();
    let (launch, before, handle) = r.running("tree", &argv, None);
    let stderr = r.output_path(&handle, "stderr");
    eventually(|| (fs::read_to_string(&stderr).ok()? == "grandchild ready\n").then_some(()));
    let pid: i32 = fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let present = presence(pid);
    let cancel = r.cancel(&handle, OWNER);
    let grandchild = json!({ "pid": 1, "before": present, "after": presence(pid) });
    r.expect(
        "grandchild-outliving-leader",
        &[
            ("launch", frame(launch)),
            ("before", frame(before)),
            ("grandchild", grandchild),
            ("cancel", frame(cancel)),
            ("output", r.output(&handle)),
        ],
    );

    let non_executable = r.workspace.join("non-executable-command");
    fs::write(&non_executable, "#!/bin/sh\nexit 0\n").unwrap();
    for (key, path) in [
        ("missing", r.workspace.join("missing-command")),
        ("non-executable", non_executable),
    ] {
        let launch = r.launch(key, &[path.to_str().unwrap()], None);
        let handle = r.handle(&launch);
        let retained = r.get(&handle);
        r.expect(
            &format!("launch-{key}"),
            &[
                ("launch", frame(launch)),
                ("retained", frame(retained)),
                ("output", r.output(&handle)),
            ],
        );
    }

    let (launch, before, handle) = r.running("repeat", PARKED, None);
    let same = r.launch("repeat", PARKED, None);
    let different = r.launch("repeat", &["/bin/false"], None);
    let retained = r.get(&handle);
    let cancel = r.cancel(&handle, OWNER);
    r.expect(
        "repeated-launch",
        &[
            ("launch", frame(launch)),
            ("before", frame(before)),
            ("sameSpec", frame(same)),
            ("differentSpec", frame(different)),
            ("retained", frame(retained)),
            ("cancel", frame(cancel)),
        ],
    );

    // Recorded divergence: Go accepts this retry because it conflates a
    // missing variable with an empty one.
    let key = "missing-versus-empty-env";
    let (launch, before, handle) =
        r.running(key, PARKED, Some(json!({ "BOTLAKE_CUSTODY_PARITY_A": "" })));
    let retry = r.launch(key, PARKED, Some(json!({ "BOTLAKE_CUSTODY_PARITY_B": "" })));
    assert!(retry.contains("different launch spec"), "{retry}");
    let accepted = divergence(key, "/sameLaunchAccepted");
    assert_eq!(accepted["bun"], false);
    let retained = r.get(&handle);
    let cancel = r.cancel(&handle, OWNER);
    r.expect(
        key,
        &[
            ("launch", frame(launch)),
            ("before", frame(before)),
            ("sameLaunchAccepted", accepted["go"].clone()),
            ("retained", frame(retained)),
            ("cancel", frame(cancel)),
        ],
    );

    let (launch, before, handle) = r.running("fenced", PARKED, None);
    let cancel = r.cancel(&handle, "other-owner");
    let list_other = r.wire("process.list-owned", json!({ "owner": "other-owner" }));
    let retained = r.get(&handle);
    let cancel_as_owner = r.cancel(&handle, OWNER);
    r.expect(
        "cancel-wrong-owner",
        &[
            ("launch", frame(launch)),
            ("before", frame(before)),
            ("cancel", frame(cancel)),
            ("listOther", frame(list_other)),
            ("retained", frame(retained)),
            ("cancelAsOwner", frame(cancel_as_owner)),
        ],
    );

    let release = Path::new(&r.root).join("custody-release");
    let argv = sh(WAITS_FOR_RELEASE, &release);
    let argv: Vec<_> = argv.iter().map(String::as_str).collect();
    let (launch, _, handle) = r.running("acknowledge", &argv, None);
    let acknowledge = |r: &mut Replay| {
        r.wire(
            "process.acknowledge",
            json!({ "owner": OWNER, "handle": handle }),
        )
    };
    let premature = acknowledge(&mut r);
    fs::write(&release, "finish\n").unwrap();
    let terminal = r.until_phase(&handle, "terminal");
    let output = r.output(&handle);
    let acknowledged = acknowledge(&mut r);
    let gone = |stream| {
        json!(if r.output_path(&handle, stream).exists() {
            "file"
        } else {
            "ENOENT"
        })
    };
    let after_ack = json!({ "stdout": gone("stdout"), "stderr": gone("stderr") });
    let get_after_ack = r.get(&handle);
    let relaunch = r.launch("acknowledge", &argv, None);
    r.expect(
        "acknowledge-then-relaunch",
        &[
            ("launch", frame(launch)),
            ("premature", frame(premature)),
            ("terminal", frame(terminal)),
            ("output", output),
            ("acknowledge", frame(acknowledged)),
            ("outputAfterAck", after_ack),
            ("getAfterAck", frame(get_after_ack)),
            ("relaunch", frame(relaunch)),
        ],
    );

    // The child reads exactly the bytes given. Whether it may seek is the Go probe's concern.
    for (key, stdin) in [
        ("nonempty-stdin", "seekable\nwith UTF-8: β and NUL: \0\n"),
        ("explicit-empty-stdin", ""),
    ] {
        let mut spec = r.spec(&["/bin/cat"], None);
        spec["stdin"] = json!(stdin);
        let launch = r.wire(
            "process.launch",
            json!({ "owner": OWNER, "key": key, "launch_spec": spec }),
        );
        let handle = r.handle(&launch);
        let terminal = r.until_phase(&handle, "terminal");
        let output = r.output(&handle);
        assert_eq!(output["stdout"], stdin);
        r.expect(
            key,
            &[
                ("launch", frame(launch)),
                ("terminal", frame(terminal)),
                ("stderr", output["stderr"].clone()),
            ],
        );
    }

    // Recorded divergence: Go resolves the command in its own PATH, custody in the launch's.
    let command = "botlake-custody-parity-path-probe";
    let supervisor_bin = Path::new(&r.root).join("bin");
    let overlay = r.workspace.join("path-overlay");
    for (dir, verdict) in [(&supervisor_bin, "supervisor"), (&overlay, "child")] {
        fs::create_dir(dir).unwrap();
        let file = dir.join(command);
        fs::write(&file, format!("#!/bin/sh\nprintf '%s\\n' '{verdict}'\n")).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let supervisor_path = r.env.insert("PATH".into(), supervisor_bin.into_os_string());
    let launch = r.launch(
        "overlaid-path",
        &[command],
        Some(json!({ "PATH": overlay })),
    );
    let handle = r.handle(&launch);
    let terminal = r.until_phase(&handle, "terminal");
    let output = r.output(&handle);
    let uses_child_path = divergence("overlaid-path", "/usesChildPath");
    assert_eq!(uses_child_path["bun"], json!(output["stdout"] == "child\n"));
    r.expect(
        "overlaid-path",
        &[
            ("launch", frame(launch)),
            ("terminal", frame(terminal)),
            ("usesChildPath", uses_child_path["go"].clone()),
            ("stderr", output["stderr"].clone()),
        ],
    );
    match supervisor_path {
        Some(path) => r.env.insert("PATH".into(), path),
        None => r.env.remove(std::ffi::OsStr::new("PATH")),
    };

    // Go launched this one and recorded no frame, so its handle takes no placeholder.
    let key = "env-name-with-equals";
    let spec = r.spec(
        &["/bin/true"],
        Some(json!({ "BOTLAKE_CUSTODY_PROBE=suffix": "value" })),
    );
    let refused = r.raw(
        "process.launch",
        json!({ "owner": OWNER, "key": key, "launch_spec": spec }),
    );
    assert!(
        refused.contains("invalid spawn environment key"),
        "{refused}"
    );
    let launched = divergence(key, "/launched");
    assert_eq!(launched["bun"], false);
    r.expect(key, &[("launched", launched["go"].clone())]);

    let key = "env-value-with-nul";
    let launch = r.launch(
        key,
        &["/bin/true"],
        Some(json!({ "BOTLAKE_CUSTODY_PROBE": "with\0nul" })),
    );
    let handle = r.handle(&launch);
    let message = divergence(key, "/launch");
    let bun = message["bun"].as_str().unwrap();
    assert!(launch.contains(bun), "{launch}");
    let launch = launch.replace(bun, message["go"].as_str().unwrap());
    r.expect(
        key,
        &[("launch", frame(launch)), ("output", r.output(&handle))],
    );

    let pid_file = Path::new(&r.root).join("shutdown.pid");
    let argv = sh(STOPS_ON_TERM, &pid_file);
    let argv: Vec<_> = argv.iter().map(String::as_str).collect();
    let (launch, before, handle) = r.running("shutdown", &argv, None);
    let pid: i32 = fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let present = presence(pid);
    block_on(r.custody.shutdown()).unwrap();
    let child = json!({ "pid": 2, "before": present, "after": presence(pid) });
    r.expect(
        "shutdown",
        &[
            ("launch", frame(launch)),
            ("before", frame(before)),
            ("child", child),
            ("output", r.output(&handle)),
        ],
    );
    let stopped: Value = serde_json::from_str(r.get(&handle).trim_end()).unwrap();
    assert_eq!(
        stopped["result"]["cancellation"],
        json!({
            "reason": "Botlake shutdown",
            "stop": "graceful",
            "observed_exit": { "code": 37, "signal": null }
        })
    );
    assert!(
        r.launch("late", PARKED, None)
            .contains("custody service is closed")
    );
}
