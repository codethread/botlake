# Context vectors

`cases.json` records the complete stdout, stderr and status of `bl --dry-run` at the pre-extraction commit named in `baseline`. `cargo test --manifest-path cli/Cargo.toml --workspace --locked` replays them. Each case uses a fresh directory outside Git, a cleared environment and the given `cwd`. `$ROOT` is its canonical fixture root. `setup` describes filesystem entries, including `.git` markers that cannot be checked into Git.

For library consumers, `workspace`, `cwd`, `payload.worktree_root` and `payload.git_common_dir` in the expected request give the resolved context. Empty worktree/common values are omitted from the request. An explicit admin workspace (including `BL_WORKSPACE`) bypasses discovery altogether.
