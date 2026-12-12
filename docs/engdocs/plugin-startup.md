# Plugin start-up cost

A plugin that changes how it loads should not make its measured surfaces slower. `scripts/plugin-startup.ts` compares them against a pinned baseline and fails when any budgeted surface's p95 grows by more than 10 ms. It covers only the surfaces below, not every way a session or hook could slow down.

Run it standalone, once per plugin, before landing a change to a plugin or its dependencies, never inside a locked `verify`. It needs the CLIs in `out/` (`mise run build:cli`):

```sh
qlock exec --lock /tmp/agent-cpu.lock -w 1800 -- mise exec -- bun scripts/plugin-startup.ts NAME
```

`NAME` is `identity`, `mail`, `paseo` or `paseo-mail`. The receipt goes to stdout, a summary to stderr. Nothing is retried, so treat the exit code as the result:

| Exit | Meaning                                                                    |
| ---- | -------------------------------------------------------------------------- |
| 0    | Valid receipt, control qualified the window, no p95 over budget            |
| 1    | Qualified window, a surface is over budget                                 |
| 2    | Invalid run or receipt, including a missing or hung host                   |
| 3    | Inconclusive: the control drifted, so there is no verdict on the candidate |

- **Method:** fixed in `method` (`scripts/plugin-startup/receipt.ts`) and restated in every receipt: 200 samples per variant after 5 discarded rounds, so the nearest-rank p95 rests on ten tail samples. A run takes minutes; hold the lock for it.
- **Baseline:** the commit `baselineSha` in `scripts/plugin-startup/receipt.ts`, rebuilt from git each run with its own frozen install and bundled by its own `scripts/plugins.ts`. The candidate is this working tree laid out the same way. Moving the pin is a deliberate act with its own review.
- **Control:** the baseline's own bytes from a second copy, sampled in the same rounds. It is never under test, so its p95 should match the baseline's. If it differs by more than the budget in either direction, this window could not have resolved the budget and the run is inconclusive. Load averages are recorded in the receipt for diagnosis only; nothing is decided from them.
- **Surfaces that decide the verdict** (budgeted at +10 ms p95 and qualified by the control): every no-peer surface. Claude and Codex hooks (`claude-hook`, `codex-hook`) are the wall time of a fresh process on an event every plugin answers without a lake. Pi and Paseo stay loaded, so they report initial registration (`pi-registration`, `paseo-registration`: import to registration against a stub host) and warm dispatch (`pi-warm-dispatch`, `paseo-warm-dispatch`: the mean cost of an ignored event once warm) as separate surfaces. These budget the cost a migration adds on its own.
- **Surfaces that are recorded only** (the `-active-` surfaces: `claude-active-hook`, `codex-active-hook`, `pi-active-session-start`, `pi-active-tool-result`, `paseo-active-lookup`, `paseo-active-turn-after`): the same hosts against a disposable lake, a real session and a seeded operation. They include the lake round trip, so they show what a user's session pays. Their deltas appear in the receipt and the evidence is validated like any other, but neither the limit nor the control's drift on them decides the verdict. Setup is outside the timed interval and each route's result is asserted after the clock stops: Mail hooks must return the seeded notice, Pi Mail the notice appended, Paseo the registered identity or the message sent. Identity's hooks answer `{}` either way, so the assertion is the lake's own record: after the timed `PostToolUse` the session's registration must say its last native event was `PostToolUse`, observed after the timer started.

`mise run test:blackbox` runs the deterministic parts: `--smoke` runs every surface once on the built `out/plugins`, and `--check-receipt FILE` judges a stored receipt again from its raw samples. It never judges host timing. The header of `scripts/plugin-startup.ts` has the sampling protocol.
