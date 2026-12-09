//! Exercises recorded custody cases on real processes, using the trace under
//! `cli/botlake/test/vectors/custody/` for shared behavior.
#![cfg(any(target_os = "macos", target_os = "linux"))]

use botlake_custody::ledger::{Custody, Env, Error, ErrorKind, Reply, SystemClock};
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

    fn wire(&mut self, operation: &str, payload: Value) -> Value {
        match self.request(operation, payload) {
            Ok(mut result) => {
                match &mut result {
                    Value::Array(records) => {
                        for record in records {
                            self.normalise_record(record);
                        }
                    }
                    record => self.normalise_record(record),
                }
                json!({ "ok": true, "result": result })
            }
            Err(error) => json!({
                "ok": false,
                "error": { "code": "botlake", "type": "error", "message": error.message }
            }),
        }
    }

    fn request(&self, operation: &str, payload: Value) -> Result<Value, Error> {
        let reply = self
            .custody
            .request(operation, payload.to_string().as_bytes(), &self.env);
        let bytes = match reply {
            Reply::Ready(result) => result,
            Reply::Later(pending) => block_on(pending),
        }?;
        Ok(serde_json::from_slice(&bytes).unwrap())
    }

    fn normalise_record(&mut self, record: &mut Value) {
        let Some(handle) = record.get("handle").and_then(Value::as_str) else {
            return;
        };
        let hex = handle.strip_prefix("process-").unwrap();
        assert_eq!(hex.len(), 32);
        assert!(hex.bytes().all(|b| b.is_ascii_hexdigit()));
        let index = self
            .handles
            .iter()
            .position(|h| h == handle)
            .unwrap_or_else(|| {
                self.handles.push(handle.to_owned());
                self.handles.len() - 1
            });
        let placeholder = format!("@parity:handle-{}", index + 1);
        let prefix = format!("{}/{handle}/", self.store);
        for member in ["stdout_ref", "stderr_ref"] {
            let path = record["output"][member].as_str().unwrap();
            let file = path.strip_prefix(&prefix).unwrap();
            record["output"][member] = json!(format!(
                "@parity:root/botlake/processes/@parity:workspace-hash-1/{placeholder}/{file}"
            ));
        }
        record["handle"] = json!(placeholder);
    }

    fn handle(&self, frame: &Value) -> String {
        let n: usize = frame["result"]["handle"]
            .as_str()
            .unwrap()
            .strip_prefix("@parity:handle-")
            .unwrap()
            .parse()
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

    fn launch(&mut self, key: &str, argv: &[&str], env: Option<Value>) -> Value {
        let spec = self.spec(argv, env);
        self.wire(
            "process.launch",
            json!({ "owner": OWNER, "key": key, "launch_spec": spec }),
        )
    }

    fn get(&mut self, handle: &str) -> Value {
        self.wire("process.get", json!({ "handle": handle }))
    }

    fn cancel(&mut self, handle: &str, owner: &str) -> Value {
        self.wire(
            "process.cancel",
            json!({ "owner": owner, "handle": handle }),
        )
    }

    fn until_phase(&mut self, handle: &str, phase: &str) -> Value {
        eventually(|| {
            let frame = self.get(handle);
            (frame["result"]["phase"] == phase).then_some(frame)
        })
    }

    /// Launch and wait for `running` and the stdout readiness marker.
    fn running(&mut self, key: &str, argv: &[&str], env: Option<Value>) -> (Value, Value, String) {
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

    fn observation(&self, case: &str) -> &Value {
        &self
            .trace
            .iter()
            .find(|entry| entry["case"] == case)
            .unwrap_or_else(|| panic!("no trace for {case}"))["observation"]
    }

    fn expect(&self, case: &str, observed: &[(&str, Value)]) {
        let expected = self.observation(case);
        for (field, value) in observed {
            let recorded = &expected[field];
            if let Some(text) = recorded
                .as_str()
                .filter(|text| text.starts_with(r#"{"ok":"#))
            {
                let expected = without_prose(serde_json::from_str(text).unwrap());
                assert_eq!(without_prose(value.clone()), expected, "{case}/{field}");
            } else {
                assert_eq!(value, recorded, "{case}/{field}");
            }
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

// The message members, including their string types, are still part of the shape.
// Ignore only their prose, not other strings such as signal names or cancellation reasons.
fn without_prose(mut frame: Value) -> Value {
    for path in ["/error/message", "/result/launch_failure/message"] {
        if let Some(Value::String(text)) = frame.pointer_mut(path) {
            text.clear();
        }
    }
    frame
}

fn sh(script: &str, arg: &Path) -> Vec<String> {
    ["/bin/sh", "-c", script, "sh", arg.to_str().unwrap()]
        .map(String::from)
        .to_vec()
}

#[test]
fn replays_recorded_custody_traces() {
    let mut r = Replay::new();

    let (launch, before, handle) = r.running("graceful", PARKED, None);
    let cancel = r.cancel(&handle, OWNER);
    let repeat = r.cancel(&handle, OWNER);
    r.expect(
        "graceful-stop",
        &[
            ("launch", launch),
            ("before", before),
            ("cancel", cancel),
            ("repeatCancel", repeat),
            ("output", r.output(&handle)),
        ],
    );

    let (launch, before, handle) = r.running("forced", IGNORES_TERM, None);
    let cancel = r.cancel(&handle, OWNER);
    r.expect(
        "forced-stop",
        &[
            ("launch", launch),
            ("before", before),
            ("cancel", cancel),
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
            ("launch", launch),
            ("before", before),
            ("grandchild", grandchild),
            ("cancel", cancel),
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
                ("launch", launch),
                ("retained", retained),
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
            ("launch", launch),
            ("before", before),
            ("sameSpec", same),
            ("differentSpec", different),
            ("retained", retained),
            ("cancel", cancel),
        ],
    );

    // A missing environment variable differs from a present but empty one.
    let key = "missing-versus-empty-env";
    let (launch, before, handle) =
        r.running(key, PARKED, Some(json!({ "BOTLAKE_CUSTODY_PARITY_A": "" })));
    let retry = r.request(
        "process.launch",
        json!({
            "owner": OWNER,
            "key": key,
            "launch_spec": r.spec(PARKED, Some(json!({ "BOTLAKE_CUSTODY_PARITY_B": "" })))
        }),
    );
    assert_eq!(retry.unwrap_err().kind, ErrorKind::Conflict);
    let retained = r.get(&handle);
    let cancel = r.cancel(&handle, OWNER);
    r.expect(
        key,
        &[
            ("launch", launch),
            ("before", before),
            ("retained", retained),
            ("cancel", cancel),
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
            ("launch", launch),
            ("before", before),
            ("cancel", cancel),
            ("listOther", list_other),
            ("retained", retained),
            ("cancelAsOwner", cancel_as_owner),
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
            ("launch", launch),
            ("premature", premature),
            ("terminal", terminal),
            ("output", output),
            ("acknowledge", acknowledged),
            ("outputAfterAck", after_ack),
            ("getAfterAck", get_after_ack),
            ("relaunch", relaunch),
        ],
    );

    // The child reads exactly the bytes given; seekability is not a wire fact.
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
                ("launch", launch),
                ("terminal", terminal),
                ("stderr", output["stderr"].clone()),
            ],
        );
    }

    // Custody resolves the command in the launch's PATH.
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
    assert_eq!(output["stdout"], "child\n");
    r.expect(
        "overlaid-path",
        &[
            ("launch", launch),
            ("terminal", terminal),
            ("stderr", output["stderr"].clone()),
        ],
    );
    match supervisor_path {
        Some(path) => r.env.insert("PATH".into(), path),
        None => r.env.remove(std::ffi::OsStr::new("PATH")),
    };

    // An environment name containing '=' is not a valid launch.
    let key = "env-name-with-equals";
    let spec = r.spec(
        &["/bin/true"],
        Some(json!({ "BOTLAKE_CUSTODY_PROBE=suffix": "value" })),
    );
    let refused = r
        .request(
            "process.launch",
            json!({ "owner": OWNER, "key": key, "launch_spec": spec }),
        )
        .unwrap();
    assert_eq!(refused["phase"], "terminal");
    assert!(refused["launch_failure"]["message"].is_string());

    let key = "env-value-with-nul";
    let launch = r.launch(
        key,
        &["/bin/true"],
        Some(json!({ "BOTLAKE_CUSTODY_PROBE": "with\0nul" })),
    );
    let handle = r.handle(&launch);
    r.expect(key, &[("launch", launch), ("output", r.output(&handle))]);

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
            ("launch", launch),
            ("before", before),
            ("child", child),
            ("output", r.output(&handle)),
        ],
    );
    let stopped = r.get(&handle);
    assert_eq!(
        stopped["result"]["cancellation"],
        json!({
            "reason": "Botlake shutdown",
            "stop": "graceful",
            "observed_exit": { "code": 37, "signal": null }
        })
    );
    let late = r.request(
        "process.launch",
        json!({ "owner": OWNER, "key": "late", "launch_spec": r.spec(PARKED, None) }),
    );
    assert_eq!(late.unwrap_err().kind, ErrorKind::Closed);
}
