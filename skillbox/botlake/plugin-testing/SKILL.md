---
name: plugin-testing
description: Use when testing Botlake's harness plugins (Claude Code, Codex, Pi) before publishing, from a local build or a plugins-v tag.
---

# Plugin testing

Test in a throwaway harness config and stay out of the real one. Every block below was run on Claude Code 2.1.334, Codex 0.172.0 and Pi-Bolt 1.4.0; anything not run is marked **unverified** with the reason. When a harness changes, re-run its section and update this file.

## Common setup

```sh
mise run plugins                  # builds out/plugins; rerun after every source change
plugins="$PWD/out/plugins"
cd "$(mktemp -d)"                 # outside any lake, so hooks run but stay silent
unset BL_WORKSPACE BL_ACTOR
```

Local builds stamp each plugin `X.Y.Z+digest`, so a rebuild with changed content is a new version to every harness. Hooks call `bun`, `botlake` and `bl` from `PATH`; a throwaway config isolates the harness, never Botlake itself.

The headless runs that prove hooks fire spend no tokens: the throwaway config has no login, so the session stops at authentication after its start hooks ran. A provider key in the environment would still bill; Pi's run passes an invalid key for that reason.

## Claude Code

Isolate and load. A local marketplace is read in place, from `out/plugins/<name>`:

```sh
export CLAUDE_CONFIG_DIR="$(mktemp -d)"
claude plugin marketplace add "$plugins"
claude plugin install botlake-mail@botlake
claude plugin install botlake-identity@botlake
```

Reload: a new session runs the rebuilt files, with no reinstall needed. In a running session, `/reload-plugins` should do the same; this is **unverified** because it needs an interactive session.

Confirm:

```sh
claude plugin list                               # each plugin: Read from …/out/plugins/<name>, enabled
claude plugin details botlake-mail@botlake       # Hooks (3)
claude -p ok --debug-file "$CLAUDE_CONFIG_DIR/debug.log" </dev/null   # exits "Not logged in"
grep -E 'SessionStart:startup .* finished|hooks module botlake-mail' "$CLAUDE_CONFIG_DIR/debug.log"
```

Each plugin's SessionStart hook should be `finished with status 0`. The `hooks module … loaded` line proves `claude.ts`. `--bare` skips hooks, so leave it off.

Clean up:

```sh
claude plugin uninstall botlake-mail@botlake
claude plugin uninstall botlake-identity@botlake
claude plugin marketplace remove botlake
rm -rf "$CLAUDE_CONFIG_DIR"; unset CLAUDE_CONFIG_DIR
```

## Codex

Isolate and load. Codex copies each plugin into `$CODEX_HOME/plugins/cache/botlake/<name>/<version>`:

```sh
export CODEX_HOME="$(mktemp -d)"
codex plugin marketplace add "$plugins"
codex plugin add botlake-mail@botlake
codex plugin add botlake-identity@botlake
```

Reload: after a rebuild, rerun `codex plugin add <name>@botlake`. This replaces the cache with the new version. Then start a new session. Changed hooks come back `modified` and need trusting again.

Confirm discovery and trust state:

```sh
hooks() { (printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"t","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"initialized"}' '{"jsonrpc":"2.0","id":2,"method":"hooks/list","params":{}}'; sleep 4) |
  timeout 20 codex app-server 2>/dev/null | jq -c 'select(.id==2).result.data[].hooks[]'; }
hooks | jq -r '"\(.pluginId) \(.eventName) \(.trustStatus)"'   # 8 hooks, untrusted
```

Codex runs only trusted hooks. In a real session, trust them in `/hooks`; this is **unverified** because `/hooks` is an interactive TUI. In the throwaway home, you can write the trust state directly. This config format is undocumented and was checked on 0.172.0:

```sh
hooks | jq -r '(.currentHash | split("/")) as $h |
  "[hooks.state.\"\(.key)\"]\ntrusted_hash = \"\($h[0])\"\ntrusted_content_hash = \"\($h[1])\"\n"' >> "$CODEX_HOME/config.toml"
hooks | jq -r .trustStatus | sort | uniq -c                     # 8 trusted
timeout 60 codex exec --skip-git-repo-check ok </dev/null         # retries, then fails 401
grep -l 'Botlake identity' "$CODEX_HOME"/sessions/*/*/*/*.jsonl  # SessionStart context was injected
```

Clean up:

```sh
codex plugin remove botlake-mail@botlake
codex plugin remove botlake-identity@botlake
codex plugin marketplace remove botlake
rm -rf "$CODEX_HOME"; unset CODEX_HOME
```

## Pi

Isolate and load. The root `package.json` in `out/plugins` declares both extensions, and Pi reads them in place:

```sh
export PI_CODING_AGENT_DIR="$(mktemp -d)"
pi install "$plugins"
```

Reload: a new `pi` process runs the rebuilt files. In a running session, `/reload` should do the same; this is **unverified** because it needs an interactive session.

Confirm:

```sh
pi list
pi doctor | grep 'run time'        # botlake-identity/pi.ts and botlake-mail/pi.ts: loaded
pi -p --offline --model anthropic/claude-haiku-5-5 --api-key invalid ok </dev/null   # 401 invalid x-api-key
grep -l 'Botlake identity' "$PI_CODING_AGENT_DIR"/sessions/*/*.jsonl
```

Use only `pi update --extensions`. A bare `pi update` self-updates the real Pi install, and `PI_CODING_AGENT_DIR` does not isolate the binary.

Clean up:

```sh
pi remove "$plugins"
rm -rf "$PI_CODING_AGENT_DIR"; unset PI_CODING_AGENT_DIR
```

## Install from a plugins-v tag

Release manifests carry the plain `X.Y.Z`, so each tag is a new version. That version change is what makes Claude Code and Codex replace their caches. Pi follows its configured git ref instead.

| Harness | Install | Upgrade to a newer tag |
| --- | --- | --- |
| Claude Code | `claude plugin marketplace add "https://github.com/codethread/botlake.git#plugins-vX.Y.Z"`, then `claude plugin install <name>@botlake` | Set `extraKnownMarketplaces.botlake.source.ref` in `settings.json` to the new tag. Re-add the marketplace at the new tag, then run `claude plugin update <name>@botlake`. Re-adding without editing the ref fails with "source doesn't match"; editing the ref alone changes nothing. |
| Codex | `codex plugin marketplace add codethread/botlake --ref plugins-vX.Y.Z`, then `codex plugin add <name>@botlake` | Set `ref` under `[marketplaces.botlake]` in `config.toml`, then run `codex plugin marketplace upgrade botlake`. |
| Pi | `pi install git:github.com/codethread/botlake@plugins-vX.Y.Z` (one package loads both plugins) | Change the ref in `settings.json` `packages`, then run `pi update --extensions`. |

The table was verified against a disposable origin with two tags, using the same commands with its URL. It was **not run against GitHub**, because origin had no `plugins-v` tag yet. To rehearse a release before tagging:

1. Run `bun scripts/plugins.ts DIR --release`. It wipes `DIR`, so copy the output into a git checkout. Commit it, make an annotated `plugins-v…` tag, and push it to a bare repository.
2. Serve that repository over smart HTTP with `bun git-http.ts ROOT PORT` (in this skill's directory). Claude Code makes shallow clones, which dumb HTTP rejects.
3. Pi accepts only https, ssh and host forms. Map a fake https host to the local server for the Pi commands only:

   ```sh
   GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=url.http://127.0.0.1:PORT/.insteadOf GIT_CONFIG_VALUE_0=https://example.test/ \
     pi install git:example.test/REPO.git@plugins-vX.Y.Z
   ```
