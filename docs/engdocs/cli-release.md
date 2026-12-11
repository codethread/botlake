# Roll back a CLI release

[`mise run release cli`](../../scripts/release/cli.ts) does the whole release; two things stay manual.

**Roll back:** never move or replace a tag. Revert the formula commit on main, which restores the previous URL, checksum and recipe together, then release a fix. `brew upgrade` does not downgrade, so anyone on the bad version must reinstall. Both releases must speak the same protocol for a running supervisor to keep working with the older commands; otherwise finish active work and stop it first, because stopping it ends its managed processes.

```sh
brew update
brew uninstall codethread/botlake/botlake
brew install codethread/botlake/botlake
```

**Soak for a day**, only when ct asks, before releasing. Build with `mise exec -- bun run build:cli`, then run `mise exec -- bun scripts/supervisor-soak.ts out/botlake 86400 REPORT.json`. It passes when it exits 0.
