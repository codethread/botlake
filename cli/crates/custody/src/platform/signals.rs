// Stable process.* exit signal values, captured from the original supervisor.
// Use these values, not localized OS descriptions or signal constants.
#[cfg(target_os = "macos")]
const SIGNALS: &[&str] = &[
    "hangup",
    "interrupt",
    "quit",
    "illegal instruction",
    "trace/BPT trap",
    "abort trap",
    "EMT trap",
    "floating point exception",
    "killed",
    "bus error",
    "segmentation fault",
    "bad system call",
    "broken pipe",
    "alarm clock",
    "terminated",
    "urgent I/O condition",
    "suspended (signal)",
    "suspended",
    "continued",
    "child exited",
    "stopped (tty input)",
    "stopped (tty output)",
    "I/O possible",
    "cputime limit exceeded",
    "filesize limit exceeded",
    "virtual timer expired",
    "profiling timer expired",
    "window size changes",
    "information request",
    "user defined signal 1",
    "user defined signal 2",
];

#[cfg(target_os = "linux")]
const SIGNALS: &[&str] = &[
    "hangup",
    "interrupt",
    "quit",
    "illegal instruction",
    "trace/breakpoint trap",
    "aborted",
    "bus error",
    "floating point exception",
    "killed",
    "user defined signal 1",
    "segmentation fault",
    "user defined signal 2",
    "broken pipe",
    "alarm clock",
    "terminated",
    "stack fault",
    "child exited",
    "continued",
    "stopped (signal)",
    "stopped",
    "stopped (tty input)",
    "stopped (tty output)",
    "urgent I/O condition",
    "CPU time limit exceeded",
    "file size limit exceeded",
    "virtual timer expired",
    "profiling timer expired",
    "window changed",
    "I/O possible",
    "power failure",
    "bad system call",
];

pub(super) fn name(signal: i32) -> String {
    SIGNALS
        .get((signal - 1) as usize)
        .map_or_else(|| format!("signal {signal}"), |s| (*s).to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn matches_recorded_signal_values() {
        let cases: Vec<Value> = serde_json::from_str(include_str!(
            "../../../../botlake/test/vectors/custody/go.json"
        ))
        .unwrap();
        let case = if cfg!(target_os = "macos") {
            "signal-names-darwin"
        } else {
            "signal-names-linux"
        };
        let signals = &cases.iter().find(|v| v["case"] == case).unwrap()["observation"]["signals"];
        for row in signals.as_array().unwrap() {
            assert_eq!(
                name(row["number"].as_i64().unwrap() as i32),
                row["name"].as_str().unwrap()
            );
        }
    }
}
