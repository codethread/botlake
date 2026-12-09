//! Compare the full request (not parsed JSON), diagnostic bytes and exit status to pre-extraction bl.
use serde::Deserialize;
use std::{collections::BTreeMap, fs, os::unix::fs::symlink, process::Command};

#[derive(Deserialize)]
struct Corpus {
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    setup: Vec<Entry>,
    cwd: String,
    args: Vec<String>,
    env: BTreeMap<String, String>,
    expect: Outcome,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Entry {
    Dir { path: String },
    File { path: String, data: String },
    Symlink { path: String, target: String },
}
#[derive(Deserialize)]
struct Outcome {
    status: i32,
    stdout: String,
    stderr: String,
}

#[test]
fn dry_run_bytes_match_baseline() {
    let corpus: Corpus = serde_json::from_str(include_str!(
        "../../botlake/test/vectors/context/cases.json"
    ))
    .unwrap();
    for case in corpus.cases {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        assert!(
            !root
                .ancestors()
                .any(|dir| dir.join(".git").symlink_metadata().is_ok()),
            "context corpus requires TMPDIR outside a Git worktree: {}",
            root.display()
        );
        let expand = |s: &str| s.replace("$ROOT", root.to_str().unwrap());
        for entry in case.setup {
            match entry {
                Entry::Dir { path } => fs::create_dir_all(root.join(path)).unwrap(),
                Entry::File { path, data } => {
                    let path = root.join(path);
                    fs::create_dir_all(path.parent().unwrap()).unwrap();
                    fs::write(path, expand(&data)).unwrap();
                }
                Entry::Symlink { path, target } => {
                    symlink(expand(&target), root.join(path)).unwrap()
                }
            }
        }
        let cwd = root.join(case.cwd);
        fs::create_dir_all(&cwd).unwrap();
        let out = Command::new(env!("CARGO_BIN_EXE_bl"))
            .current_dir(cwd)
            .args(case.args.iter().map(|a| expand(a)))
            .env_clear()
            .envs(case.env.into_iter().map(|(k, v)| (k, expand(&v))))
            .output()
            .unwrap();
        let name = case.name;
        assert_eq!(
            out.status.code(),
            Some(case.expect.status),
            "{name}: status"
        );
        // stdout is a JSON line: substitute the JSON-escaped spelling of the fixture path.
        let quoted = serde_json::to_string(root.to_str().unwrap()).unwrap();
        assert_eq!(
            out.stdout,
            case.expect
                .stdout
                .replace("$ROOT", &quoted[1..quoted.len() - 1])
                .as_bytes(),
            "{name}: stdout"
        );
        assert_eq!(
            out.stderr,
            expand(&case.expect.stderr).as_bytes(),
            "{name}: stderr"
        );
    }
}
