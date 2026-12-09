use botlake_context::default_workspace;
use std::{fs, os::unix::fs::symlink};

#[test]
fn go_admin_keeps_non_symlink_spelling() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path().canonicalize().unwrap();
    // Go EvalSymlinks returns the spelling from readlink, then appends the marker
    // spelling from gitContext; realpath would instead use the disk's spelling.
    let repo = root.join("Project");
    fs::create_dir_all(repo.join(".GIT")).unwrap();
    fs::write(repo.join(".GIT/HEAD"), "ref: refs/heads/main\n").unwrap();
    let spelling = if repo.join(".git").exists() {
        "PROJECT"
    } else {
        fs::rename(repo.join(".GIT"), repo.join(".git")).unwrap();
        "Project"
    };
    symlink(spelling, root.join("alias")).unwrap();
    assert_eq!(
        default_workspace(root.join("alias").to_str().unwrap(), "").unwrap(),
        root.join(spelling).to_str().unwrap()
    );
    assert_eq!(
        default_workspace("/no/such/cwd", "explicit").unwrap(),
        "explicit"
    );
}
